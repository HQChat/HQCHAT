# DNS, the zone's TLS settings, the site Worker and the origin certificate.
# The origin is proxied; the hqn/1 gateway is DNS-only on its own reserved IP.
#
# Provider v5. The v4 resources reach their v5 form without being recreated:
# the DNS records by the moved blocks below, the rest by the provider's own
# state upgraders (v5.19+). The zone settings' v4 resource has no v5 schema:
# infra/scripts/terraform.sh drops its state entry, and each setting is then
# "created", which for a zone setting is a PATCH to the value it already has.

data "cloudflare_zone" "this" {
  filter = {
    name = local.env.cloudflare.zone
  }
}

locals {
  zone_id = data.cloudflare_zone.this.id
  # The site's hostnames carry the Worker routes; the API host (the one the apps
  # call) reaches the same origin but never the Worker.
  site_hosts   = concat([local.env.domain], local.env.siteDomains)
  origin_hosts = concat(local.site_hosts, compact([try(local.env.apiHost, "")]))
  worker_paths = [
    "/", "/security", "/open-source", "/compare", "/faq", "/crypto", "/download", "/privacy", "/terms", "/eula", "/support", "/donate",
    "/robots.txt", "/sitemap.xml", "/llms.txt", "/favicon.svg", "/apple-touch-icon.png", "/og.png",
    "/fonts/inter.woff2", "/fonts/mono.woff2", "/live.js",
    "/shots/chats.webp", "/shots/conversation.webp", "/shots/contact.webp",
    "/announcement", "/announcement.json", "/announcement/edit", "/android", "/report-abuse",
  ]
}

# Record names are written in full, as the v5 API returns them, so a plan
# never shows a short name changing into its long form.
resource "cloudflare_dns_record" "origin" {
  for_each = toset(local.origin_hosts)
  zone_id  = local.zone_id
  name     = each.key
  type     = "A"
  # Marked sensitive so a plan or apply log never shows the origin's address.
  content = sensitive(digitalocean_droplet.host["app"].ipv4_address)
  proxied = true
  ttl     = 1
  comment = "${local.name} origin"
}

resource "cloudflare_dns_record" "hqn" {
  zone_id = local.zone_id
  name    = local.env.hqnHost
  type    = "A"
  content = digitalocean_reserved_ip.hqn.ip_address
  proxied = false
  ttl     = 300
  comment = "${local.name} hqn/1 gateway"
}

moved {
  from = cloudflare_record.origin
  to   = cloudflare_dns_record.origin
}

moved {
  from = cloudflare_record.hqn
  to   = cloudflare_dns_record.hqn
}

moved {
  from = cloudflare_record.caa
  to   = cloudflare_dns_record.caa
}

# Zone-wide records, rules and settings belong to the environment that owns
# the zone.
locals {
  zone_owner = local.env.cloudflare.zoneSettings
  # The CAs Cloudflare's edge certificates come from; Cloudflare adds its own
  # CAA entries for them too. The origin certificate is Cloudflare's private
  # Origin CA and is not subject to CAA.
  caa_issuers = try(local.env.cloudflare.caaIssuers, ["letsencrypt.org", "pki.goog", "ssl.com"])
  # One cloudflare_zone_setting per setting (v5 has no single override
  # resource). 0-RTT stays off: early data can be replayed.
  zone_settings = local.zone_owner ? {
    ssl                      = "strict"
    always_use_https         = "on"
    automatic_https_rewrites = "on"
    min_tls_version          = "1.3"
    tls_1_3                  = "on"
    websockets               = "on"
    brotli                   = "on"
    http3                    = "on"
    "0rtt"                   = "off"
    security_level           = "medium"
    browser_check            = "on"
  } : {}
}

resource "cloudflare_zone_setting" "this" {
  for_each   = local.zone_settings
  zone_id    = local.zone_id
  setting_id = each.key
  value      = each.value
}

resource "cloudflare_zone_setting" "security_header" {
  count      = local.zone_owner ? 1 : 0
  zone_id    = local.zone_id
  setting_id = "security_header"
  value = {
    strict_transport_security = {
      enabled            = true
      max_age            = 31536000
      include_subdomains = true
      preload            = true
      nosniff            = true
    }
  }
}

# DNSSEC for the zone; the DS record at the registrar is set by hand.
resource "cloudflare_zone_dnssec" "this" {
  count   = local.zone_owner ? 1 : 0
  zone_id = local.zone_id
  status  = "active"
}

# Only these CAs may issue for the zone: the apps trust any public CA for the
# API host, so a mis-issued certificate is otherwise accepted.
resource "cloudflare_dns_record" "caa" {
  for_each = local.zone_owner ? toset(local.caa_issuers) : toset([])
  zone_id  = local.zone_id
  name     = local.env.cloudflare.zone
  type     = "CAA"
  ttl      = 3600
  comment  = "${local.name} CAA"
  data = {
    flags = 0
    tag   = "issue"
    value = each.value
  }
}

# Per-address limits at the edge for sign-in and the username lookup, on top
# of the origin's own. Rate-limiting rules depend on the Cloudflare plan, so
# an environment turns them on (cloudflare.rateLimit); the free plan allows
# one rule with a 10 s period and a 10 s block.
resource "cloudflare_ruleset" "rate_limit" {
  count   = local.zone_owner && try(local.env.cloudflare.rateLimit, false) ? 1 : 0
  zone_id = local.zone_id
  name    = "${local.name} rate limits"
  kind    = "zone"
  phase   = "http_ratelimit"

  rules = [{
    description = "sign-in and username lookup"
    expression  = "(starts_with(http.request.uri.path, \"/auth/\") or http.request.uri.path eq \"/users\")"
    action      = "block"
    enabled     = true
    ratelimit = {
      characteristics     = ["ip.src", "cf.colo.id"]
      period              = 10
      requests_per_period = 50
      mitigation_timeout  = 10
    }
  }]
}

# The current announcement (/announcement, /announcement.json), the editor's
# wrong-password counters, and the report form's counters.
resource "cloudflare_workers_kv_namespace" "announcements" {
  count      = local.env.cloudflare.site ? 1 : 0
  account_id = local.env.cloudflare.accountId
  title      = "${local.name}-announcements"
}

# Exact paths only: the same host serves the API, and a glob would route it to the Worker.
# Signs the token the report form carries (/report-abuse), so a form that was
# never served, or served to another address, is refused.
resource "random_password" "report_form_key" {
  count   = local.env.cloudflare.site ? 1 : 0
  length  = 48
  special = false
}

resource "cloudflare_workers_script" "site" {
  count              = local.env.cloudflare.site ? 1 : 0
  account_id         = local.env.cloudflare.accountId
  script_name        = "hqchat-site"
  content            = file("${path.module}/../../apps/site/src/index.js")
  main_module        = "index.js"
  compatibility_date = "2025-01-01"

  bindings = concat(
    [
      {
        type         = "kv_namespace"
        name         = "ANNOUNCEMENTS"
        namespace_id = cloudflare_workers_kv_namespace.announcements[0].id
      },
      # The front page's people-online line (GET /usage/online on the server).
      # The API host never reaches the Worker, so the subrequest goes to the origin.
      {
        type = "plain_text"
        name = "ONLINE_URL"
        text = "https://${try(local.env.apiHost, local.env.domain)}/usage/online"
      },
      {
        type = "secret_text"
        name = "REPORT_FORM_KEY"
        text = random_password.report_form_key[0].result
      },
    ],
    # The report form (/report-abuse) sends its email through Resend. Without
    # the key the form says it is off; the rest of the site is unchanged.
    var.resend_api_key == "" ? [] : [
      {
        type = "secret_text"
        name = "RESEND_API_KEY"
        text = var.resend_api_key
      },
    ],
    # Where reports go and the address they come from, when the environment
    # names them (cloudflare.reportTo, cloudflare.reportFrom); otherwise the
    # Worker uses the site's contact address and reports@ on the site's host.
    [
      for name, text in {
        REPORT_TO   = try(local.env.cloudflare.reportTo, "")
        REPORT_FROM = try(local.env.cloudflare.reportFrom, "")
      } : { type = "plain_text", name = name, text = text } if text != ""
    ],
    # Without the hash the editor answers 503; the page and feed still work.
    var.announce_password_hash == "" ? [] : [
      {
        type = "secret_text"
        name = "ANNOUNCE_PASSWORD_HASH"
        text = var.announce_password_hash
      },
    ],
  )
}

resource "cloudflare_workers_route" "site" {
  for_each = local.env.cloudflare.site ? {
    for pair in setproduct(local.site_hosts, local.worker_paths) : "${pair[0]}${pair[1]}" => pair
  } : {}
  zone_id = local.zone_id
  pattern = each.key
  script  = cloudflare_workers_script.site[0].script_name
}

resource "tls_private_key" "origin" {
  algorithm   = "ECDSA"
  ecdsa_curve = "P256"
}

resource "tls_cert_request" "origin" {
  private_key_pem = tls_private_key.origin.private_key_pem
  subject {
    common_name = local.env.domain
  }
  # Sorted: another order is another CSR, and another CSR replaces (and so
  # revokes) the certificate the origin serves.
  dns_names = sort(local.origin_hosts)
}

resource "cloudflare_origin_ca_certificate" "origin" {
  csr                = tls_cert_request.origin.cert_request_pem
  hostnames          = sort(local.origin_hosts)
  request_type       = "origin-ecc"
  requested_validity = 5475
}
