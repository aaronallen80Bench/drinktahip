# Tahip

Website for Tahip, a small brand of single-estate tableya (Filipino drinking chocolate), cacao nibs and coffee from the Bukidnon highlands of Mindanao, Philippines. The page tells the story behind the name, shows what is coming, and collects email addresses from people who want to hear when the first batch is ready.

**Live site:** https://drinktahip.com

![Tahip home page](docs/screenshot.jpg)

## Built with

- One static HTML page with inline CSS and plain JavaScript
- Cloudflare Pages, with a Pages Function (`functions/api/signup.js`) that saves sign-ups to Cloudflare KV (binding `SIGNUPS`, set in the Cloudflare dashboard)

## Features

- Full-screen hero that plays short aerial clips of the Bukidnon highlands, with smaller 720p files for phones and a still poster image while video loads
- Email sign-up with a honeypot field against bots; one record per address, keeping the first-seen date
- Custom 404 page, favicons and web app manifest

## Also in this repo: `/delivery` (early prototype)

`delivery/` is the first prototype of a local food-delivery app for Malaybalay, built here before it moved to its own site and repo (Dali Kaon). It is not linked from drinktahip.com. It is a single HTML page with customer, kitchen, rider and owner views, backed by a Pages Function (`functions/api/hatod/`) and a Cloudflare D1 database (binding `HATOD_DB`). Staff PINs come from a Cloudflare secret (`HATOD_PINS`); none are stored here. Food photos in `delivery/img/` are AI-generated samples.

## Notes

Large or unused media (extra video encodes and unused photos) were left out to keep the repo small.

## Credits and rights

Built by Aaron Allen. The Tahip name, logo, photos and video are the brand's property. All rights reserved; this code is shared to show the work, not licensed for reuse.
