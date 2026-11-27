# Field Notes

A photo album with a bundled sample collection and PostgreSQL-backed uploads. The database stores uploaded originals and their collection names. A photo added on the upload hostname appears in the album when it reloads.

Open **My photos → New collection** to create a named collection. Pick a collection when adding photos, or create one from the upload form.

## Deploy on the Z.com VPS

1. Install Docker with the Compose plugin. Place the Field Notes project on the VPS.
2. In Z.com Cloud, open the existing DNS zone for `huangbuilds.tech` and add the two records below. If the DNS editor asks for a full name, use the hostname in the third column. The domain already uses Z.com Cloud nameservers. [Z.com Cloud A-record guide](https://cloud.z.com/jp/guide/cp-add_a_record_to_dns/)

   | Type | Name in the zone | Full hostname | Value |
   | --- | --- | --- | --- |
   | A | `photo` | `photo.huangbuilds.tech` | Z.com VPS public IPv4 |
   | A | `upload.photo` | `upload.photo.huangbuilds.tech` | Same VPS public IPv4 |

   Allow inbound TCP ports 80 and 443 on the VPS for Caddy. UDP port 443 is optional for HTTP/3.
3. Copy `.env.example` to `.env`. The gallery and upload hostnames are prefilled. Generate a database password with `openssl rand -hex 32`. Run the command below once for the gallery password and once for the upload password. Paste each resulting hash between the single quotes in `.env` so Compose preserves the dollar signs.

   ```sh
   docker run --rm -it --entrypoint caddy caddy:2-alpine hash-password
   ```

4. Validate the Compose settings and start the services.

   ```sh
   docker compose config --quiet
   docker compose up -d --build
   docker compose ps
   ```

5. Once DNS resolves and Caddy provisions the certificates, use [the gallery](https://photo.huangbuilds.tech/) to browse. To add photos, open [the upload subdomain](https://upload.photo.huangbuilds.tech/) directly, sign in with the upload credentials, and select **Add photos**.

Caddy manages HTTPS certificates. PostgreSQL and the Node server are reachable on Docker networks. Caddy is the only service that publishes host ports. The `postgres_data` volume persists originals and metadata across container updates.

Back up the album data before moving or upgrading the VPS. The backup contains the original photos.

```sh
docker compose exec -T db pg_dump -U fieldnotes -Fc fieldnotes > fieldnotes.dump
```

## Develop locally

With PostgreSQL running locally and an empty database created, use Node.js 22 or later.

```sh
npm ci
DATABASE_URL='postgresql://user:password@127.0.0.1:5432/fieldnotes' npm start
```

Open `http://localhost:8765/`. This loopback mode allows uploads on the same hostname. Keep `ALBUM_DOMAIN` and `UPLOAD_DOMAIN` unset in local development.

If you previously saved photos to browser storage, run the local server at the same address and port in the same browser. Open **Add photos → Import photos from this browser** to copy them into PostgreSQL. Browser-only copies stay available in their original storage. Opening `index.html` directly uses the browser-only album.

Uploads accept JPEG, PNG, WebP, GIF, and AVIF. Each upload can hold up to 10 photos, with 20 MB per photo and 50 MB total.
