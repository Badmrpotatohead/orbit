// Decimal source boundaries use strings and BigInt. Money inside Ledger is
// always a safe integer; no binary floating point arithmetic prices a record.
const TWO_DIGIT = new Set(('AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BMD BND BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CNY COP CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD UYU UZS VES WST XCD YER ZAR ZMW').split(' '));
const ZERO_DIGIT = new Set('BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF'.split(' '));
const THREE_DIGIT = new Set('BHD IQD JOD KWD LYD OMR TND'.split(' '));

export function currencyDigits(currency) {
  if (TWO_DIGIT.has(currency)) return 2;
  if (ZERO_DIGIT.has(currency)) return 0;
  if (THREE_DIGIT.has(currency)) return 3;
  if (currency === 'CLF' || currency === 'UYW') return 4;
  throw new Error(`Unsupported currency: ${currency}`);
}

export function safeMinor(value) {
  const result = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(result)) throw new Error('Money must be a safe integer in minor units');
  return result;
}

export function toMinor(value, currency = 'USD') {
  const digits = currencyDigits(currency);
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw new Error('Missing or invalid monetary amount');
  const fraction = match[3] || '';
  const power = digits + Number(match[4] || 0) - fraction.length;
  if (Math.abs(power) > 100) throw new Error('Monetary exponent out of range');
  let amount = BigInt(match[2] + fraction);
  if (power >= 0) amount *= 10n ** BigInt(power);
  else {
    const divisor = 10n ** BigInt(-power);
    amount = (amount + divisor / 2n) / divisor;
  }
  return safeMinor(match[1] === '-' ? -amount : amount);
}

export function sumMoney(rows, currency) {
  const currencies = new Set(rows.map(r => r.currency));
  const bases = new Set(rows.map(r => r.basis));
  if (currencies.size > 1 || (currency && [...currencies].some(c => c !== currency)))
    throw new Error('Cannot sum different currencies');
  if (bases.size > 1) throw new Error('Cannot sum different amount bases');
  return safeMinor(rows.reduce((n, r) => n + BigInt(safeMinor(r.amount_minor)), 0n));
}

export function netMinor(row) {
  if(row.category==='advertising')return -safeMinor(row.amount_minor);
  if (['dispute','reversal','transfer','payout','adjustment'].includes(row.kind)) return safeMinor(row.amount_minor);
  const kind = ['credit', 'refund'].includes(row.kind) ? row.against_kind : row.kind;
  return safeMinor(row.amount_minor) * (kind === 'revenue' ? 1 : -1);
}
