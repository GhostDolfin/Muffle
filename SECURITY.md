# Security policy

Muffle runs on every page you visit, so security problems matter. Thank you for helping keep it safe.

## Supported versions

Security fixes go into the latest version only.

| Version | Supported |
| ------- | --------- |
| 0.2.x   | Yes       |
| 0.1.x   | No        |

## Reporting a problem

Please don't report security problems in public issues, where anyone could misuse them before they're fixed.

Report them privately instead: open this repository's **Security** tab, go to **Advisories** and choose
**Report a vulnerability**. Only the maintainer sees your report.

Please include:

- what the problem is and what an attacker could do with it
- the steps to reproduce it
- the Muffle version, and the browser and version you used

You'll get a reply once the report has been read, and a note when a fix is released.

## What counts as a security problem

- A web page that can read Muffle's settings, control it or switch it off
- A filter list that can make Muffle do anything beyond blocking requests and hiding parts of pages
- Anything that lets someone change the filter lists Muffle downloads, for example on public Wi-Fi

Ads that get through, or pages that a filter breaks, aren't security problems. Please open a normal issue for
those.
