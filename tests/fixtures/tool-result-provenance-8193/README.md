# Prompt #8193 binary transport fixtures

`synthetic-16x16.png` is the exact credential-free, synthetic PNG embedded in
the independent reproduction. Its base64 naturally matches the existing token
redaction pattern. Do not replace it with repeated placeholder bytes.

`synthetic.pdf` is a separate, valid one-page PDF 1.4 using Helvetica and a
plain synthetic transport-fixture sentence. Its stream length, object offsets,
cross-reference table and trailer are validated by the provenance suite.
It is not a PNG relabeled as a document. A populated synthetic vault includes
a substring of its encoding to verify that opaque bytes never enter redaction.

| Fixture | Bytes | SHA-256 |
| --- | ---: | --- |
| PNG | 852 | `92e88da07b6602dfe154e93fba3e1bf4d40eba968049d3ca53124f2aae87aeb8` |
| PDF | 606 | `e81c9abcef1e158a74f1cf0516fa32f194e52ae2714ba6d2f35b31b846ebe004` |

Run through `node scripts/run-electron-node-test.mjs tests/tool-result-provenance-8190.test.mjs`.
Fixture-local Git binary attributes prevent line-ending conversion from changing
the PDF stream lengths, cross-reference offsets or hash on Windows checkouts.
