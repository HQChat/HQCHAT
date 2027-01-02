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
    "/", "/security", "/protocol", "/open-source", "/compare", "/faq", "/post-quantum-messaging", "/messenger-without-phone-number", "/signal-alternative", "/hqc", "/harvest-now-decrypt-later", "/crypto", "/download", "/privacy", "/terms", "/eula", "/legal", "/law-enforcement", "/fr", "/fr/securite", "/fr/open-source", "/fr/comparer", "/fr/faq", "/fr/messagerie-post-quantique", "/fr/messagerie-sans-numero-de-telephone", "/fr/don",
    "/numbers", "/assurance", "/about", "/changelog", "/press", "/support", "/donate",
    "/robots.txt", "/sitemap.xml", "/llms.txt", "/llms-full.txt", "/favicon.svg", "/favicon.ico", "/apple-touch-icon.png", "/og.png",
    "/.well-known/security.txt", "/0dbb7afdbcc067fa4b9d9a0257768c40.txt",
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
  zone_settings = local.zone_owner ? local.zone_settings_floor : {}
  zone_settings_floor = {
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
  }
  security_header = {
    strict_transport_security = {
      enabled            = true
      max_age            = 31536000
      include_subdomains = true
      preload            = true
      nosniff            = true
    }
  }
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
  value      = local.security_header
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

# Mail in the zone's name comes from the report form's provider, which signs
# for it, and from nowhere else: a receiver is told to refuse the rest.
resource "cloudflare_dns_record" "dmarc" {
  count   = local.zone_owner ? 1 : 0
  zone_id = local.zone_id
  name    = "_dmarc.${local.env.cloudflare.zone}"
  type    = "TXT"
  ttl     = 3600
  comment = "${local.name} DMARC"
  content = "\"v=DMARC1; p=reject; sp=reject\""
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

# The current announcement (/announcement, /announcement.json).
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

# The Worker's modules: index.js is the main one, and it imports the others by
# these names. A site test (apps/site/test/limits.test.mjs) holds this list to
# the imports.
locals {
  site_source  = "${path.module}/../../apps/site/src"
  site_modules = ["announcement.js", "limits.js"]
}

resource "cloudflare_workers_script" "site" {
  count       = local.env.cloudflare.site ? 1 : 0
  account_id  = local.env.cloudflare.accountId
  script_name = "hqchat-site"
  # The main module ends with a comment that names the other modules' hashes,
  # so a change in any module is a change in this content: the provider plans
  # the upload from it.
  content = join("", [
    file("${local.site_source}/index.js"),
    "\n// modules: ${join(" ", [for name in local.site_modules : filesha256("${local.site_source}/${name}")])}\n",
  ])
  main_module        = "index.js"
  compatibility_date = "2025-01-01"

  files = {
    for name in local.site_modules : name => {
      content_file = "${local.site_source}/${name}"
      content_type = "application/javascript+module"
    }
  }

  # The class that counts for the site's limits (apps/site/src/limits.js): the
  # editor's password attempts and the report form's reports. It keeps its
  # counts in the object's own SQLite store.
  migrations = {
    new_tag            = "v1"
    new_sqlite_classes = ["Counters"]
  }

  bindings = concat(
    [
      {
        type         = "kv_namespace"
        name         = "ANNOUNCEMENTS"
        namespace_id = cloudflare_workers_kv_namespace.announcements[0].id
      },
      {
        type       = "durable_object_namespace"
        name       = "COUNTERS"
        class_name = "Counters"
      },
      # The numbers page's people-online line (GET /usage/online on the server).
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

# Zones that hold nothing but the site (cloudflare.siteZones): a domain the
# site is reached at, with its www. The Worker answers every address in them,
# so the route is the whole host. That is only safe because no server lives
# there: the same route in the API's zone would hand the apps' requests to the
# site, which is why that zone lists exact paths above and is refused here.
#
# The names resolve to Cloudflare and to nothing behind it. 100:: is the
# discard prefix: a proxied record needs an address, and this one says there is
# no origin, so a request the Worker did not answer cannot reach the server.
#
# The first zone is the site's address; the others forward to it. The Worker
# holds the same fact (CANONICAL_HOST in apps/site/src/index.js, and a site
# test that the two agree): it serves that host and sends every other one to
# it, the server's host included, so no zone is ever a second copy of the site.
locals {
  site_zones      = local.env.cloudflare.site ? try(local.env.cloudflare.siteZones, []) : []
  site_zone_hosts = { for pair in setproduct(local.site_zones, ["", "www."]) : "${pair[1]}${pair[0]}" => pair[0] }
}

data "cloudflare_zone" "site" {
  for_each = toset(local.site_zones)
  filter = {
    name = each.key
  }
}

resource "cloudflare_dns_record" "site_zone" {
  for_each = local.site_zone_hosts
  zone_id  = data.cloudflare_zone.site[each.value].id
  name     = each.key
  type     = "AAAA"
  content  = "100::"
  proxied  = true
  ttl      = 1
  comment  = "${local.name} site, no origin"
}

resource "cloudflare_workers_route" "site_zone" {
  for_each = local.site_zone_hosts
  zone_id  = data.cloudflare_zone.site[each.value].id
  pattern  = "${each.key}/*"
  script   = cloudflare_workers_script.site[0].script_name

  lifecycle {
    precondition {
      condition     = each.value != local.env.cloudflare.zone && !contains(local.origin_hosts, each.key)
      error_message = "${each.value} is the API's zone: a whole-host route there would send the apps' requests to the site."
    }
  }
}

# The same floor as the API's zone: TLS, HSTS, DNSSEC and the CAs that may issue.
resource "cloudflare_zone_setting" "site_zone" {
  for_each   = { for pair in setproduct(local.site_zones, keys(local.zone_settings_floor)) : "${pair[0]}/${pair[1]}" => pair }
  zone_id    = data.cloudflare_zone.site[each.value[0]].id
  setting_id = each.value[1]
  value      = local.zone_settings_floor[each.value[1]]
}

resource "cloudflare_zone_setting" "site_zone_security_header" {
  for_each   = toset(local.site_zones)
  zone_id    = data.cloudflare_zone.site[each.key].id
  setting_id = "security_header"
  value      = local.security_header
}

resource "cloudflare_zone_dnssec" "site_zone" {
  for_each = toset(local.site_zones)
  zone_id  = data.cloudflare_zone.site[each.key].id
  status   = "active"
}

resource "cloudflare_dns_record" "site_zone_caa" {
  for_each = { for pair in setproduct(local.site_zones, local.caa_issuers) : "${pair[0]}/${pair[1]}" => pair }
  zone_id  = data.cloudflare_zone.site[each.value[0]].id
  name     = each.value[0]
  type     = "CAA"
  ttl      = 3600
  comment  = "${local.name} CAA"
  data = {
    flags = 0
    tag   = "issue"
    value = each.value[1]
  }
}

# The site's addresses, tidied before a Worker route is tried. A route is an
# exact path and Cloudflare matches it against the whole URL, so a page asked
# for with a query string (?utm_source=, ?fbclid=), a trailing slash or a
# capital letter matches no route and gets the API's "not found". These rules
# send such a request to the page's one address instead. They name the site's
# pages only: no API path is listed, and the API host is not matched at all.
#
# An environment turns them on (cloudflare.siteRedirects), because they need
# one more permission on the deploy token than the rest of this file: Single
# Redirect: Edit. Without it the apply fails here; setting the switch to false
# is the way back.
locals {
  # Pages a person or a crawler may be sent to, as opposed to the files they load.
  site_pages = [for p in local.worker_paths : p if !strcontains(p, ".") && p != "/announcement/edit"]
  # Written as a rules-language set: {"/" "/security" ...}.
  site_host_set    = "{${join(" ", [for h in local.site_hosts : "\"${h}\""])}}"
  site_page_set    = "{${join(" ", [for p in local.site_pages : "\"${p}\""])}}"
  site_slashed_set = "{${join(" ", [for p in local.site_pages : "\"${p}/\"" if p != "/"])}}"
  site_file_set    = "{${join(" ", [for p in local.worker_paths : "\"${p}\"" if strcontains(p, ".")])}}"
  # Where a tidied address lands: the site's own domain when it has one (the
  # first of cloudflare.siteZones), so the former host forwards in one step.
  site_origin = "https://${try(local.site_zones[0], local.env.domain)}"
}

resource "cloudflare_ruleset" "site_redirects" {
  count   = local.zone_owner && local.env.cloudflare.site && try(local.env.cloudflare.siteRedirects, false) ? 1 : 0
  zone_id = local.zone_id
  name    = "${local.name} site addresses"
  kind    = "zone"
  phase   = "http_request_dynamic_redirect"

  rules = [
    {
      ref         = "site_trailing_slash"
      description = "a page asked for with a trailing slash"
      expression  = "(http.host in ${local.site_host_set} and lower(http.request.uri.path) in ${local.site_slashed_set})"
      action      = "redirect"
      enabled     = true
      action_parameters = {
        from_value = {
          status_code           = 301
          preserve_query_string = false
          target_url = {
            expression = "lower(concat(\"${local.site_origin}\", substring(http.request.uri.path, 0, -1)))"
          }
        }
      }
    },
    {
      ref         = "site_capitals"
      description = "a page asked for with capital letters"
      expression  = "(http.host in ${local.site_host_set} and lower(http.request.uri.path) in ${local.site_page_set} and not http.request.uri.path in ${local.site_page_set})"
      action      = "redirect"
      enabled     = true
      action_parameters = {
        from_value = {
          status_code           = 301
          preserve_query_string = false
          target_url = {
            expression = "lower(concat(\"${local.site_origin}\", http.request.uri.path))"
          }
        }
      }
    },
    {
      ref         = "site_query_string"
      description = "a page or one of its files asked for with a query string"
      expression  = "(http.host in ${local.site_host_set} and http.request.method in {\"GET\" \"HEAD\"} and (http.request.uri.path in ${local.site_page_set} or http.request.uri.path in ${local.site_file_set}) and http.request.uri.query ne \"\")"
      action      = "redirect"
      enabled     = true
      action_parameters = {
        from_value = {
          status_code           = 301
          preserve_query_string = false
          target_url = {
            expression = "concat(\"${local.site_origin}\", http.request.uri.path)"
          }
        }
      }
    },
    {
      ref         = "site_index_html"
      description = "the front page under its file name"
      expression  = "(http.host in ${local.site_host_set} and lower(http.request.uri.path) in {\"/index.html\" \"/index.htm\" \"/home\"})"
      action      = "redirect"
      enabled     = true
      action_parameters = {
        from_value = {
          status_code           = 301
          preserve_query_string = false
          target_url = {
            value = "${local.site_origin}/"
          }
        }
      }
    },
  ]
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

# The edge's own certificate towards the origin. The origin's port admits
# Cloudflare's addresses, which every Cloudflare customer's traffic comes
# from; a client certificate only this zone holds tells this zone's traffic
# from theirs. cloudflare.originPulls in the environment:
#   "ask"      the edge presents the certificate; the origin asks for it and
#              the server's journal counts the requests that came without
#   "require"  the origin refuses a connection without it
# Absent, none of this exists. The origin trusts the authority below and no
# other, and the authority signs this one certificate.
locals {
  origin_pulls = local.zone_owner && coalesce(var.origin_pulls, try(local.env.cloudflare.originPulls, "off")) != "off"
}

resource "tls_private_key" "pull_ca" {
  count     = local.origin_pulls ? 1 : 0
  algorithm = "RSA"
  rsa_bits  = 4096
}

resource "tls_self_signed_cert" "pull_ca" {
  count           = local.origin_pulls ? 1 : 0
  private_key_pem = tls_private_key.pull_ca[0].private_key_pem
  subject {
    common_name = "${local.name} origin pulls"
  }
  is_ca_certificate     = true
  validity_period_hours = 15 * 8760
  allowed_uses          = ["cert_signing", "crl_signing"]
}

resource "tls_private_key" "pull" {
  count     = local.origin_pulls ? 1 : 0
  algorithm = "RSA"
  rsa_bits  = 4096
}

resource "tls_cert_request" "pull" {
  count           = local.origin_pulls ? 1 : 0
  private_key_pem = tls_private_key.pull[0].private_key_pem
  subject {
    common_name = local.env.cloudflare.zone
  }
}

# Issued again a year before it lapses, by whichever apply comes first: the
# authority stays, so the origin accepts the new one as it did the old.
resource "tls_locally_signed_cert" "pull" {
  count                 = local.origin_pulls ? 1 : 0
  cert_request_pem      = tls_cert_request.pull[0].cert_request_pem
  ca_private_key_pem    = tls_private_key.pull_ca[0].private_key_pem
  ca_cert_pem           = tls_self_signed_cert.pull_ca[0].cert_pem
  validity_period_hours = 5 * 8760
  early_renewal_hours   = 8760
  allowed_uses          = ["digital_signature", "client_auth"]
}

resource "cloudflare_authenticated_origin_pulls_certificate" "zone" {
  count       = local.origin_pulls ? 1 : 0
  zone_id     = local.zone_id
  certificate = tls_locally_signed_cert.pull[0].cert_pem
  private_key = tls_private_key.pull[0].private_key_pem
}

resource "cloudflare_authenticated_origin_pulls_settings" "zone" {
  count      = local.origin_pulls ? 1 : 0
  zone_id    = local.zone_id
  enabled    = true
  depends_on = [cloudflare_authenticated_origin_pulls_certificate.zone]
}
