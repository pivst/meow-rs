// The factory can be installed only once per process, so this test has its
// own integration binary and runs independently of other DNS tests.
use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use hickory_proto::op::{Message, MessageType};
use hickory_proto::rr::RecordType;
use hickory_proto::serialize::binary::{BinDecodable, BinEncodable};
use meow_dns::{set_socket_factory, ClientError, DnsClient, SocketFactory};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};

struct RejectTcp;

impl SocketFactory for RejectTcp {
    fn bind_udp(&self) -> Pin<Box<dyn Future<Output = io::Result<UdpSocket>> + Send + '_>> {
        panic!("loopback UDP must bypass the factory")
    }

    fn connect_tcp(
        &self,
        _: SocketAddr,
    ) -> Pin<Box<dyn Future<Output = io::Result<TcpStream>> + Send + '_>> {
        Box::pin(async { Err(io::Error::other("new factory rejected TCP")) })
    }
}

#[tokio::test]
async fn udp_fallback_keeps_factory_from_start_of_exchange() {
    let tcp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = tcp.local_addr().unwrap();
    let udp = UdpSocket::bind(addr).await.unwrap();
    let client = DnsClient::udp(addr).with_timeout(Duration::from_secs(2));

    let udp_server = async {
        let mut buf = [0; 512];
        for first in [true, false] {
            let (n, peer) = udp.recv_from(&mut buf).await.unwrap();
            if first {
                // The first exchange is already on the wire. Only later
                // exchanges should see the newly installed factory.
                assert!(set_socket_factory(Arc::new(RejectTcp)).is_ok());
            }
            let mut response = Message::from_bytes(&buf[..n]).unwrap();
            response.metadata.message_type = MessageType::Response;
            response.metadata.truncation = true;
            udp.send_to(&response.to_bytes().unwrap(), peer)
                .await
                .unwrap();
        }
    };
    let tcp_server = async {
        let (mut stream, _) = tcp.accept().await.unwrap();
        let len = stream.read_u16().await.unwrap();
        let mut wire = vec![0; usize::from(len)];
        stream.read_exact(&mut wire).await.unwrap();
        let mut response = Message::from_bytes(&wire).unwrap();
        response.metadata.message_type = MessageType::Response;
        let wire = response.to_bytes().unwrap();
        stream
            .write_u16(u16::try_from(wire.len()).unwrap())
            .await
            .unwrap();
        stream.write_all(&wire).await.unwrap();
    };
    let queries = async {
        let first = client
            .query("first.example", RecordType::A)
            .await
            .expect("fallback must keep the original socket factory");
        assert!(!first.metadata.truncation);
        let second = client.query("second.example", RecordType::A).await;
        assert!(
            matches!(second, Err(ClientError::Io(error)) if error.to_string() == "new factory rejected TCP")
        );
    };

    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(udp_server, tcp_server, queries);
    })
    .await
    .expect("loopback DNS exchange timed out");
}
