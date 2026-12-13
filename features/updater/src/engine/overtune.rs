use ring::signature::{ED25519, UnparsedPublicKey};
use serde::Deserialize;

use super::super::protocol::{self, Manifest};

#[derive(Deserialize)]
struct Envelope {
    payload: String,
    signature: Vec<u8>,
}

#[derive(Deserialize)]
struct Keys {
    stable: [u8; 32],
    nightly: [u8; 32],
}

/// Проверяет исходные байты манифеста до разбора адресов и контрольных сумм.
pub(super) fn verified_manifest(
    text: &str,
    url: &str,
    targets: &[&str],
    channel: &str,
) -> Result<Manifest, String> {
    let keys: Keys = serde_json::from_str(include_str!("../../overtune-keys.json"))
        .map_err(|e| e.to_string())?;
    let key = match channel {
        "stable" => keys.stable,
        "nightly" => keys.nightly,
        _ => return Err("Неизвестный канал Overtune".into()),
    };
    let envelope: Envelope = serde_json::from_str(text).map_err(|e| e.to_string())?;
    UnparsedPublicKey::new(&ED25519, key)
        .verify(envelope.payload.as_bytes(), &envelope.signature)
        .map_err(|_| "Неверная подпись обновления Overtune")?;
    let manifest = protocol::parse_manifest_targets(&envelope.payload, url, targets)?;
    let installed = option_env!("OVERTUNE_SEQUENCE")
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .ok_or("Не указан номер сборки Overtune")?;
    if manifest.sequence < installed || manifest.channel != channel {
        return Err("Манифест устарел или относится к другому каналу Overtune".into());
    }
    Ok(manifest)
}
