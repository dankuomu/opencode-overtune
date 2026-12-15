use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::{Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};

use crate::wire::RemoteProxyConfig;

const REALM: &str = "Overtune Research";
const HEAD_TIMEOUT: Duration = Duration::from_secs(5);
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);

pub(super) fn proxy() -> Option<RemoteProxyConfig> {
    static PROXY: OnceLock<Option<RemoteProxyConfig>> = OnceLock::new();
    PROXY.get_or_init(|| start().ok()).clone()
}

fn start() -> io::Result<RemoteProxyConfig> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let user = crate::passkeys::random_token();
    let password = crate::passkeys::random_token();
    let auth = Arc::new(format!(
        "Basic {}",
        STANDARD.encode(format!("{user}:{password}"))
    ));
    thread::Builder::new()
        .name("research-proxy".into())
        .spawn(move || {
            for incoming in listener.incoming() {
                let Ok(client) = incoming else { continue };
                if Arc::strong_count(&auth) > 48 {
                    continue;
                }
                let auth = Arc::clone(&auth);
                let _ = thread::Builder::new()
                    .name("research-connect".into())
                    .spawn(move || {
                        let _ = connect(client, &auth);
                    });
            }
        })?;
    Ok(RemoteProxyConfig {
        host: "127.0.0.1".into(),
        port,
        username: Some(user),
        password: Some(password),
        realm: Some(REALM.into()),
    })
}

fn connect(mut client: TcpStream, auth: &str) -> io::Result<()> {
    client.set_write_timeout(Some(HEAD_TIMEOUT))?;
    let deadline = Instant::now() + HEAD_TIMEOUT;
    let mut reader = BufReader::new(&client).take(16_384);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        client.set_read_timeout(Some(deadline.saturating_duration_since(Instant::now())))?;
        if reader.read_line(&mut head)? == 0 {
            return Ok(());
        }
    }
    if !reader.get_ref().buffer().is_empty() {
        return Ok(());
    }
    let mut lines = head.lines();
    let Some(host) = lines
        .next()
        .and_then(|line| line.strip_prefix("CONNECT "))
        .and_then(|target| target.strip_suffix(":443 HTTP/1.1"))
        .filter(|host| {
            !host.contains(['/', '\\', '?', '#', '@'])
                && browser_policy::is_public_http_url(&format!("https://{host}/"))
        })
    else {
        return client.write_all(
            b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
    };
    if !lines.any(|line| {
        line.split_once(':').is_some_and(|(key, value)| {
            key.eq_ignore_ascii_case("Proxy-Authorization") && value.trim() == auth
        })
    }) {
        return write!(
            client,
            "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"{REALM}\"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
        );
    }
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let addresses: Vec<_> = (host, 443).to_socket_addrs()?.collect();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|addr| !browser_policy::is_public_ip(addr.ip()))
    {
        return client.write_all(
            b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
    }
    let Some(mut upstream) = addresses
        .iter()
        .take(4)
        .find_map(|addr| TcpStream::connect_timeout(addr, HEAD_TIMEOUT).ok())
    else {
        return client.write_all(
            b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
    };
    for socket in [&client, &upstream] {
        socket.set_read_timeout(Some(IDLE_TIMEOUT))?;
        socket.set_write_timeout(Some(IDLE_TIMEOUT))?;
    }
    client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
    let mut source = client.try_clone()?;
    let mut sink = upstream.try_clone()?;
    let sender = thread::Builder::new()
        .name("research-upload".into())
        .spawn(move || {
            let _ = io::copy(&mut source, &mut sink);
            let _ = sink.shutdown(Shutdown::Write);
        })?;
    let _ = io::copy(&mut upstream, &mut client);
    let _ = client.shutdown(Shutdown::Both);
    let _ = upstream.shutdown(Shutdown::Both);
    let _ = sender.join();
    Ok(())
}
