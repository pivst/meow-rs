use hickory_proto::{
    op::{Message, Query, ResponseCode},
    rr::RecordType,
};
use meow_config::load_config_from_str;
use meow_dns::DnsServer;

async fn answer(config: &meow_config::Config, host: &str, kind: RecordType) -> Message {
    let mut q = Message::new(
        7,
        hickory_proto::op::MessageType::Query,
        hickory_proto::op::OpCode::Query,
    );
    q.add_query(Query::query(host.parse().unwrap(), kind));
    Message::from_vec(
        &DnsServer::handle_query(&q.to_vec().unwrap(), &config.dns.resolver)
            .await
            .unwrap(),
    )
    .unwrap()
}

#[tokio::test]
async fn ordered_rule_set_precedence_survives_nested_logic_and_regex_commas() {
    let dir = tempfile::tempdir().unwrap();
    let provider = dir.path().join("domains.yaml");
    std::fs::write(
        &provider,
        "payload:\n  - DOMAIN-REGEX,^api[0-9]{1,3}\\.example$\n  - DOMAIN-SUFFIX,special.example\n",
    )
    .unwrap();
    let yaml = format!(
        r#"
strict: true
rule-providers:
  domains: {{type: file, behavior: classical, path: '{}'}}
dns:
  enable: true
  nameserver: [rcode://refused]
  response-rules:
    - {{match: 'ok.special.example', action: refused}}
    - {{match: 'rule-set:domains', action: nodata}}
    - {{match: '*', action: refused}}
rules: ['AND,((RULE-SET,domains),(NETWORK,tcp)),REJECT','MATCH,DIRECT']
"#,
        provider.display()
    );
    let path = dir.path().join("config.yaml");
    std::fs::write(&path, yaml).unwrap();
    let cfg = meow_config::load_config(path.to_str().unwrap())
        .await
        .unwrap();
    for host in ["api123.example", "x.special.example"] {
        assert_eq!(
            answer(&cfg, host, RecordType::A)
                .await
                .metadata
                .response_code,
            ResponseCode::NoError
        );
    }
    let rebuilt = meow_config::parse_dns_from_raw(
        &cfg.raw,
        None,
        &cfg.proxies,
        Some(&cfg.rule_providers),
        None,
        Some(&cfg.dns.resolver),
        Some(&cfg.dialer_registry),
    )
    .await
    .expect("API DNS rebuild must retain candidate providers for nested policy rules");
    let mut query = Message::new(
        7,
        hickory_proto::op::MessageType::Query,
        hickory_proto::op::OpCode::Query,
    );
    query.add_query(Query::query(
        "api123.example".parse().unwrap(),
        RecordType::A,
    ));
    let response = DnsServer::handle_query(&query.to_vec().unwrap(), &rebuilt.resolver)
        .await
        .unwrap();
    assert_eq!(
        Message::from_vec(&response).unwrap().metadata.response_code,
        ResponseCode::NoError
    );
    for host in ["api1234.example", "ok.special.example", "elsewhere.example"] {
        assert_eq!(
            answer(&cfg, host, RecordType::A)
                .await
                .metadata
                .response_code,
            ResponseCode::Refused
        );
    }
}

#[tokio::test]
async fn matched_upstream_refusal_does_not_fall_through_to_default() {
    let cfg = load_config_from_str(
        r#"
strict: true
dns:
  enable: true
  nameserver: [rcode://success]
  nameserver-policy: {private.example: rcode://refused}
  nameserver-policy-exclusive: true
  response-rules:
    - {match: 'private.example', action: forward}
"#,
    )
    .await
    .unwrap();
    // A refused address lookup becomes SERVFAIL at the resolver boundary;
    // a generic lookup preserves REFUSED. Neither may become default NODATA.
    assert_ne!(
        answer(&cfg, "private.example", RecordType::A)
            .await
            .metadata
            .response_code,
        ResponseCode::NoError
    );
    assert_eq!(
        answer(&cfg, "private.example", RecordType::TXT)
            .await
            .metadata
            .response_code,
        ResponseCode::Refused
    );
}
