// Synthetic Pix-style code with EMV fields and a CRC-16/CCITT-FALSE checksum.
const tlv = (id, value) => id + String(value.length).padStart(2, '0') + value;

function crc(text) {
  let value = 0xffff;
  for (const byte of Buffer.from(text)) {
    value ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      value = value & 0x8000 ? (value << 1) ^ 0x1021 : value << 1;
    }
    value &= 0xffff;
  }
  return value.toString(16).toUpperCase().padStart(4, '0');
}

export function pix({ amount, txid, currency = '986', name = 'FABLE SHOP' }) {
  const payee = tlv('00', 'br.gov.bcb.pix') + tlv('01', 'shop.example.invalid');
  const body = tlv('00', '01') + tlv('26', payee) + tlv('52', '0000') + tlv('53', currency)
    + (amount === null ? '' : tlv('54', amount)) + tlv('58', 'BR') + tlv('59', name)
    + tlv('60', 'SAO PAULO') + tlv('62', tlv('05', txid)) + '6304';
  return body + crc(body);
}
