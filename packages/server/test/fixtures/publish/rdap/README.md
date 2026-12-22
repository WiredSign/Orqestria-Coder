# RDAP fixtures

**Hand-written, not recorded.** These files were written by hand in the shapes the RFCs define, so
`detect.test.ts` can read a registrar and an expiry date without asking a real RDAP server.

- `dns-bootstrap.json`: a shortened IANA bootstrap file for domain names
  (`https://data.iana.org/rdap/dns.json`, RFC 9224). It names services for `com`, `net` and a
  group of Google Registry TLDs, and on purpose has no entry for `hu`.
- `domain-pelda-shop-com.json`: an RDAP domain answer (RFC 9083 §5.3) for the made-up domain
  `pelda-shop.com`, shaped like Verisign's: a `registrar` entity with a vCard `fn`, a nested
  `abuse` entity with a name of its own, and `registration`, `expiration` and
  `last update of RDAP database` events.

The registrar, the handles and the dates are invented. Replace a file with a recorded answer when
one is measured, and say so here.
