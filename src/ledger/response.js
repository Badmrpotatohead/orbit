// Measured old September DTO: 8,305,423 bytes for 308,936 entries. The
// operator's 2 MiB ceiling is deliberately generous for grouped figures.
export const LEDGER_RESPONSE_BYTES = 2 * 1024 * 1024;
export const LEDGER_PAGE_SIZE = 200;
export function ledgerResponseError(bytes) {
  console.error(`[ledger] response exceeds aggregate/page cap: ${bytes} > ${LEDGER_RESPONSE_BYTES} bytes`);
  return Object.assign(new Error('Ledger response exceeded its size limit. Choose a narrower period or group.'), {status:413});
}
export function encodeLedgerResponse(data) {
  const json=JSON.stringify(data),bytes=Buffer.byteLength(json);
  if(bytes>LEDGER_RESPONSE_BYTES)throw ledgerResponseError(bytes);
  return json;
}
