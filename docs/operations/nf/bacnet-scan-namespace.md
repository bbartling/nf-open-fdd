---
title: BACnet scan namespace
parent: NF operations
nav_order: 6
---

# BACnet scan namespace

[`tools/bacnet-scan/bacnet_site_scan.py`](../../tools/bacnet-scan/bacnet_site_scan.py) runs on a PC, walks the BACnet/IP wire with
bacpypes3 and writes CSV and Turtle. It is separate from the app, which has no RDF. The Turtle holds standard `bacnet:` terms from
`BACnetGraph` plus derived topology and scan facts under `scan:`, bound to **`urn:bacnet-site-scan:`**
(`tools/bacnet-scan/scan_namespace.json`): what devices answered on the LAN during a scan.

The older lab scanner used `urn:bacnet-scan:`, so exports from both eras are distinguishable ([Port notes](PORT_NOTES.html)).
