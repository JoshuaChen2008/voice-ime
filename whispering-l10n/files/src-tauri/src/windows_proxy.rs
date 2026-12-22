use std::env;

pub fn init() {
    // hyper-util skips ProxyOverride when NO_PROXY is set, so merge both sources.
    let overrides = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .and_then(|key| key.get_string("ProxyOverride"))
        .unwrap_or_default();
    let bypass = normalize([
        env::var("NO_PROXY").as_deref().unwrap_or_default(),
        env::var("no_proxy").as_deref().unwrap_or_default(),
        overrides.as_str(),
    ]);
    // Windows environment names are case-insensitive. This also updates no_proxy.
    env::set_var("NO_PROXY", bypass);
}

fn normalize<'a>(sources: impl IntoIterator<Item = &'a str>) -> String {
    let mut entries = Vec::<String>::new();
    for source in sources
        .into_iter()
        .chain(["localhost,127.0.0.1,127.0.0.0/8,::1"])
    {
        for token in source.split([',', ';']).map(str::trim) {
            if let Some(entry) = translate(token) {
                if !entries.iter().any(|s| s.eq_ignore_ascii_case(&entry)) {
                    entries.push(entry);
                }
            }
        }
    }
    // hyper-util matches '*' only for domains and tests literal IPs separately.
    if entries.iter().any(|s| s == "*") {
        for subnet in ["0.0.0.0/0", "::/0"] {
            if !entries.iter().any(|s| s == subnet) {
                entries.push(subnet.to_owned());
            }
        }
    }
    entries.join(",")
}

fn translate(token: &str) -> Option<String> {
    if token.is_empty() || token.eq_ignore_ascii_case("<local>") {
        return None;
    }
    if token == "*" || !token.contains('*') {
        return Some(token.to_owned());
    }
    if let Some(domain) = token.strip_prefix("*.") {
        return (!domain.is_empty() && !domain.contains('*')).then(|| format!(".{domain}"));
    }
    // WinINET can qualify an IPv4 wildcard with a port. NO_PROXY matches hosts.
    let host = match token.split_once(':') {
        Some((host, port)) => {
            port.parse::<u16>().ok()?;
            host
        }
        None => token,
    };
    let mut octets = [0u8; 4];
    let mut bits = 0;
    for (i, part) in host.strip_suffix(".*")?.split('.').enumerate() {
        if i >= 3 {
            return None;
        }
        octets[i] = part.parse().ok()?;
        bits += 8;
    }
    Some(format!("{}/{bits}", std::net::Ipv4Addr::from(octets)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_bypass_list() {
        assert_eq!(
            normalize(["localhost;127.*;192.168.*;10.*;172.16.*;<local>;*.ts.net;100.*"]),
            "localhost,127.0.0.0/8,192.168.0.0/16,10.0.0.0/8,172.16.0.0/16,.ts.net,100.0.0.0/8,127.0.0.1,::1"
        );
    }

    #[test]
    fn merges_environment_and_registry_in_order() {
        assert_eq!(
            normalize([
                " EXAMPLE.org, ::1;10.0.0.0/8",
                "example.ORG,LOCALHOST",
                "10.*;*.ts.net;.TS.NET"
            ]),
            "EXAMPLE.org,::1,10.0.0.0/8,LOCALHOST,.ts.net,127.0.0.1,127.0.0.0/8"
        );
    }

    #[test]
    fn preserves_bypass_all() {
        assert_eq!(
            normalize(["*", " * "]),
            "*,localhost,127.0.0.1,127.0.0.0/8,::1,0.0.0.0/0,::/0"
        );
    }

    #[test]
    fn ignores_invalid_wildcards() {
        assert_eq!(
            normalize(["; ,<LOCAL>;999.*;10.256.*;1.2.3.4.*;a*b;*.*;*.foo.*"]),
            "localhost,127.0.0.1,127.0.0.0/8,::1"
        );
    }

    #[test]
    fn handles_subnets_and_ipv6() {
        assert_eq!(
            normalize(["192.168.1.*:80;172.31.*;::1;fd00::/8"]),
            "192.168.1.0/24,172.31.0.0/16,::1,fd00::/8,localhost,127.0.0.1,127.0.0.0/8"
        );
    }
}
