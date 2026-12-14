const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encode_image(bytes, mime) {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 3) {
        const bits = bytes[i] << 16 | bytes[i + 1] << 8 | bytes[i + 2];
        parts.push(ALPHABET[bits >>> 18] + ALPHABET[bits >>> 12 & 63]
            + (i + 1 < bytes.length ? ALPHABET[bits >>> 6 & 63] : "=")
            + (i + 2 < bytes.length ? ALPHABET[bits & 63] : "="));
    }
    return "data:image/" + mime + ";base64," + parts.join("");
}

module.exports = { encode_image, ALPHABET };
