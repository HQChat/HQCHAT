# Media blobs: an R2 bucket, read publicly through its own domain, written
# only through URLs the server signs: a Worker on the same domain checks the
# signature and writes the bucket, so an upload and a download go to one host
# and no storage provider's name is on the wire. Nothing here exists until
# the environment names a media block:
#
#   "media": { "bucket": "hqchat-media", "domain": "privatemedia.hqchat.app", "zone": "hqchat.app" }
#
# The domain is its own origin, and nothing on the zone sets cookies or uses
# web storage (the API authenticates with bearer tokens), so it shares none
# with the site or the API. A cookie scoped to the whole zone would reach
# it: never set one. Blobs are ciphertext under secrets the server never sees; the
# bucket has no jurisdiction, no replication and no backups, and a blob is
# gone 14 days after upload whether or not its receiver deleted it.

locals {
  media = try(local.env.media, null)
  # The token's one resource: this bucket, as R2 names it (no jurisdiction).
  media_bucket_resource = local.media == null ? "" : "com.cloudflare.edge.r2.bucket.${local.env.cloudflare.accountId}_default_${local.media.bucket}"
  media_lifetime_days   = 14
}

data "cloudflare_zone" "media" {
  count = local.media == null ? 0 : 1
  filter = {
    name = local.media.zone
  }
}

resource "cloudflare_r2_bucket" "media" {
  count      = local.media == null ? 0 : 1
  account_id = local.env.cloudflare.accountId
  name       = local.media.bucket
  # No jurisdiction: "default" is the bucket's name in the token's resource.
  jurisdiction = "default"
}

resource "cloudflare_r2_bucket_lifecycle" "media" {
  count       = local.media == null ? 0 : 1
  account_id  = local.env.cloudflare.accountId
  bucket_name = cloudflare_r2_bucket.media[0].name
  rules = [{
    id         = "blobs-expire"
    enabled    = true
    conditions = { prefix = "" }
    delete_objects_transition = {
      condition = { type = "Age", max_age = local.media_lifetime_days * 86400 }
    }
    # Uploads are single PUTs; a stray multipart upload is never completed.
    abort_multipart_uploads_transition = {
      condition = { type = "Age", max_age = 86400 }
    }
  }]
}

# No r2.dev address: the custom domain below is the only way in.
resource "cloudflare_r2_managed_domain" "media" {
  count       = local.media == null ? 0 : 1
  account_id  = local.env.cloudflare.accountId
  bucket_name = cloudflare_r2_bucket.media[0].name
  enabled     = false
}

resource "cloudflare_r2_custom_domain" "media" {
  count       = local.media == null ? 0 : 1
  account_id  = local.env.cloudflare.accountId
  bucket_name = cloudflare_r2_bucket.media[0].name
  domain      = local.media.domain
  zone_id     = data.cloudflare_zone.media[0].id
  enabled     = true
  min_tls     = "1.3"
}

# What every blob is served with, whatever its stored metadata says: never
# sniffed, never a document, never embedded by another origin, no referrer.
# The upload Worker already stores octet-stream, attachment and no-store.
resource "cloudflare_ruleset" "media_headers" {
  count   = local.media == null ? 0 : 1
  zone_id = data.cloudflare_zone.media[0].id
  name    = "${local.name} media headers"
  kind    = "zone"
  phase   = "http_response_headers_transform"

  rules = [{
    description = "safe headers on media blobs"
    expression  = "(http.host eq \"${local.media.domain}\")"
    action      = "rewrite"
    enabled     = true
    action_parameters = {
      headers = {
        "X-Content-Type-Options"       = { operation = "set", value = "nosniff" }
        "Content-Security-Policy"      = { operation = "set", value = "default-src 'none'; sandbox" }
        "Cross-Origin-Resource-Policy" = { operation = "set", value = "same-origin" }
        "Referrer-Policy"              = { operation = "set", value = "no-referrer" }
      }
    }
  }]
}

# The server's credential, for its own deletes and its read of a file a
# report names: object read and write on this
# bucket and nothing else (no group is narrower). Its S3 key pair is the token's id and the SHA-256 of its value; both
# reach the app host in its bundle (outputs.tf). The permission group is
# "Workers R2 Storage Bucket Item Write", whose id is the same on every
# account (developers.cloudflare.com/r2/api/tokens).
locals {
  r2_object_write_group = "2efd5506f9c8494dacb1fa10a3e7d5b6"
}

resource "cloudflare_account_token" "media" {
  count      = local.media == null ? 0 : 1
  account_id = local.env.cloudflare.accountId
  name       = "${local.name}-media"
  policies = [{
    effect            = "allow"
    permission_groups = [{ id = local.r2_object_write_group }]
    resources         = jsonencode({ (local.media_bucket_resource) = "*" })
  }]
}

# Uploads. The server signs a PUT to `/up/{blob id}` on the media domain
# (services/server/src/server/upload-host.ts); the Worker there checks the
# signature under the key both hold and writes the bucket through its binding
# (infra/workers/media-upload.mjs). The route covers `/up/*` only: every other
# path stays the bucket's own, so downloads never run the Worker. The domain
# takes a request body of 100 MB at most on this plan, above the server's
# 64 MB limit on a blob.
resource "random_bytes" "media_upload_key" {
  count  = local.media == null ? 0 : 1
  length = 32
}

resource "cloudflare_workers_script" "media_upload" {
  count              = local.media == null ? 0 : 1
  account_id         = local.env.cloudflare.accountId
  script_name        = "${local.name}-media-upload"
  content            = file("${path.module}/../workers/media-upload.mjs")
  main_module        = "media-upload.mjs"
  compatibility_date = "2025-01-01"

  bindings = [
    {
      type        = "r2_bucket"
      name        = "BUCKET"
      bucket_name = cloudflare_r2_bucket.media[0].name
    },
    {
      type = "secret_text"
      name = "UPLOAD_KEY"
      text = random_bytes.media_upload_key[0].hex
    },
  ]
}

resource "cloudflare_workers_route" "media_upload" {
  count   = local.media == null ? 0 : 1
  zone_id = data.cloudflare_zone.media[0].id
  pattern = "${local.media.domain}/up/*"
  script  = cloudflare_workers_script.media_upload[0].script_name

  # A route needs the host's proxied record, which the bucket's domain makes.
  depends_on = [cloudflare_r2_custom_domain.media]
}
