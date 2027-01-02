# What an environment must never be, asserted against a mocked apply: no
# credentials, no network.
#
#   cd infra/terraform && terraform init -backend=false && terraform test

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      id = "00000000000000000000000000000000"
    }
  }
  mock_data "cloudflare_ip_ranges" {
    defaults = {
      ipv4_cidrs = ["173.245.48.0/20"]
      ipv6_cidrs = ["2400:cb00::/32"]
    }
  }
  mock_resource "cloudflare_account_token" {
    defaults = {
      id    = "0123456789abcdef0123456789abcdef"
      value = "mock-token-value"
    }
  }
}

mock_provider "digitalocean" {
  mock_data "digitalocean_ssh_keys" {
    defaults = {
      ssh_keys = []
    }
  }
  mock_resource "digitalocean_droplet" {
    defaults = {
      id                   = "424242"
      ipv4_address         = "203.0.113.10"
      ipv4_address_private = "10.110.0.2"
    }
  }
  mock_resource "digitalocean_reserved_ip" {
    defaults = {
      ip_address = "198.51.100.20"
    }
  }
  mock_resource "digitalocean_database_connection_pool" {
    defaults = {
      private_uri = "postgresql://app:pw@private-db:25061/hqchat?sslmode=require"
    }
  }
  mock_resource "digitalocean_database_cluster" {
    defaults = {
      port = 25060
    }
  }
}

variables {
  image_url  = "https://cache.example.test/images/production/x.qcow2"
  image_name = "hqchat-production-x"
}

run "production" {
  command = apply

  variables {
    environment = "production"
    age_identities = {
      app  = "AGE-SECRET-KEY-PQ-1APPTEST"
      mqtt = "AGE-SECRET-KEY-PQ-1MQTTTEST"
      sim  = "AGE-SECRET-KEY-PQ-1SIMTEST"
    }
  }

  assert {
    condition = alltrue([
      for r in digitalocean_firewall.app.inbound_rule : toset(r.source_addresses) == toset(local.cloudflare_ranges)
      if contains(["80", "443"], coalesce(r.port_range, "-"))
    ])
    error_message = "The origin's 80/443 must admit Cloudflare and nothing else."
  }
  assert {
    condition = length([
      for r in digitalocean_firewall.mqtt.inbound_rule : r
      if contains(coalesce(r.source_addresses, []), "0.0.0.0/0") && r.protocol != "icmp"
    ]) == 1
    error_message = "Exactly one broker rule may admit the whole internet: hqn/1 on 443."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.mqtt.inbound_rule :
      !contains(["1883", "1884", "8083", "8084", "8085", "18083", "4370", "5369", "8081"], coalesce(r.port_range, "-"))
    ])
    error_message = "EMQX's listeners, Erlang distribution, and noise-gw's health port, WebSocket and hide carrier must never be published."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.app.outbound_rule :
      contains(["443", "53", "123"], coalesce(r.port_range, "-")) || r.protocol == "icmp" || !contains(coalesce(r.destination_addresses, []), "0.0.0.0/0")
    ])
    error_message = "The app host reaches the internet on HTTPS, DNS and NTP only."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.app.inbound_rule : toset(r.source_addresses) == toset(local.ssh_sources)
      if r.port_range == "22"
    ])
    error_message = "The app host's SSH admits the environment's adminSshSources, or any address when it names none."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.mqtt.inbound_rule : toset(r.source_tags) == toset(["hqchat-production-app"])
      if r.port_range == "22" || r.protocol == "udp"
    ])
    error_message = "SSH and WireGuard reach the broker from the app host only."
  }
  assert {
    condition     = toset([for r in digitalocean_database_firewall.pg.rule : "${r.type}:${r.value}"]) == toset(["tag:hqchat-production-app", "tag:hqchat-production-sim"])
    error_message = "Only the app host and the sim node may reach the database."
  }
  assert {
    condition     = contains(digitalocean_droplet.host["sim"].tags, "hqchat-production-sim") && jsondecode(digitalocean_droplet.host["sim"].user_data).role == "sim"
    error_message = "An environment that sizes the sim node gets its droplet, tagged with its role."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.sim[0].inbound_rule :
      r.protocol == "icmp" || (r.port_range == "22" && toset(r.source_addresses) == toset(local.ssh_sources))
    ])
    error_message = "The sim node publishes no service port; SSH admits what the app host's does."
  }
  assert {
    condition = alltrue([
      for r in digitalocean_firewall.sim[0].outbound_rule :
      contains(["443", "53", "123"], coalesce(r.port_range, "-")) || r.protocol == "icmp" ||
      (r.port_range == "25061" && toset(r.destination_addresses) == toset([local.env.vpcRange]))
    ])
    error_message = "The sim node reaches the internet on HTTPS, DNS and NTP only, and the VPC on the database pool only."
  }
  assert {
    condition     = keys(wireguard_asymmetric_key.host) == ["app", "mqtt"] && keys(output.bundle.sim) == ["database_url_sim", "pg_ca_cert"]
    error_message = "The sim node is not on the WireGuard link; its bundle holds its database login and the cluster CA only."
  }
  assert {
    condition     = digitalocean_database_connection_pool.sim[0].user == "hqcat_sim" && strcontains(output.bundle.sim.database_url_sim, "sslmode=verify-full")
    error_message = "The sim node connects as hqcat_sim, through its own pool, with the server's certificate verified."
  }
  assert {
    condition     = alltrue([for r in cloudflare_dns_record.origin : r.proxied])
    error_message = "Origin records must be proxied; the origin's address is never published."
  }
  assert {
    condition     = cloudflare_dns_record.dmarc[0].name == "_dmarc.hqchat.app" && strcontains(cloudflare_dns_record.dmarc[0].content, "p=reject; sp=reject")
    error_message = "Receivers are told to refuse mail in the zone's name, and its subdomains', that they cannot verify."
  }
  assert {
    condition     = !cloudflare_dns_record.hqn.proxied && cloudflare_dns_record.hqn.content != digitalocean_droplet.host["app"].ipv4_address
    error_message = "The hqn/1 record is DNS-only and must not name the origin."
  }
  assert {
    condition     = cloudflare_zone_setting.this["ssl"].value == "strict" && cloudflare_zone_setting.this["0rtt"].value == "off"
    error_message = "TLS to the origin must be verified (strict), and 0-RTT stays off."
  }
  assert {
    condition     = length(cloudflare_authenticated_origin_pulls_certificate.zone) + length(cloudflare_authenticated_origin_pulls_settings.zone) + length(tls_private_key.pull) == 0 && !contains(keys(output.bundle.app), "origin_pull_ca")
    error_message = "An environment that does not turn origin pulls on has no certificate for them, at the edge or in the bundle."
  }
  assert {
    condition     = cloudflare_zone_setting.this["min_tls_version"].value == "1.3"
    error_message = "The edge speaks TLS 1.3 only."
  }
  assert {
    condition     = cloudflare_zone_dnssec.this[0].status == "active" && length(cloudflare_dns_record.caa) > 0
    error_message = "The zone owner signs the zone (DNSSEC) and limits issuance (CAA)."
  }
  assert {
    condition     = cloudflare_zone_setting.security_header[0].value.strict_transport_security.enabled && cloudflare_zone_setting.security_header[0].value.strict_transport_security.nosniff
    error_message = "The edge sends HSTS and nosniff."
  }
  assert {
    condition = alltrue([
      for r in cloudflare_ruleset.site_redirects[0].rules :
      strcontains(r.expression, "http.host in {\"hqchat.app\" \"www.hqchat.app\"}") && !strcontains(r.expression, "api.hqchat.app")
    ])
    error_message = "A site redirect names the site's hosts; the apps' API host is never redirected."
  }
  assert {
    condition = alltrue([
      for r in cloudflare_ruleset.site_redirects[0].rules : alltrue([
        for api in ["/auth", "/users", "/mqtt", "/stripe", "/health", "/supporters", "/usage", "/donate/checkout", "/donate/thanks", "/announcement/edit"] :
        !strcontains(r.expression, "\"${api}\"") && !strcontains(r.expression, "\"${api}/\"")
      ])
    ])
    error_message = "A site redirect lists pages only; an API path would lose its query string."
  }
  assert {
    condition = alltrue([
      for r in cloudflare_ruleset.site_redirects[0].rules :
      r.action_parameters.from_value.status_code == 301 && !r.action_parameters.from_value.preserve_query_string &&
      !strcontains(r.expression, "matches") && !strcontains(r.expression, "*")
    ])
    error_message = "Site redirects are permanent, drop the query string, and use no regular expression (not on the free plan) and no glob."
  }
  assert {
    condition = alltrue([
      for r in cloudflare_ruleset.site_redirects[0].rules :
      strcontains(coalesce(r.action_parameters.from_value.target_url.expression, r.action_parameters.from_value.target_url.value), "https://frncaa.com")
    ])
    error_message = "A tidied address on the former host lands on the site's own domain in one step, not on the former host again."
  }
  assert {
    condition     = alltrue([for k, _ in cloudflare_workers_route.site : !strcontains(k, "*")])
    error_message = "Worker routes are exact paths; a glob would route the API to the site."
  }
  assert {
    condition = (
      contains([for b in cloudflare_workers_script.site[0].bindings : "${b.type} ${b.name} ${b.class_name}" if b.type == "durable_object_namespace"], "durable_object_namespace COUNTERS Counters") &&
      cloudflare_workers_script.site[0].migrations.new_sqlite_classes == tolist(["Counters"]) &&
      cloudflare_workers_script.site[0].migrations.new_tag != null
    )
    error_message = "The site's limits count in a Durable Object: the script binds COUNTERS to the class its migration creates."
  }
  assert {
    condition     = alltrue([for name, f in cloudflare_workers_script.site[0].files : f.content_type == "application/javascript+module" && fileexists(f.content_file)])
    error_message = "Every module the site imports is uploaded with it, as a module."
  }
  assert {
    condition     = toset(cloudflare_origin_ca_certificate.origin.hostnames) == toset(["hqchat.app", "www.hqchat.app", "api.hqchat.app"])
    error_message = "The origin certificate must cover every proxied hostname, the apps' API host included."
  }
  assert {
    condition     = cloudflare_dns_record.origin["api.hqchat.app"].name == "api.hqchat.app" && cloudflare_dns_record.origin["api.hqchat.app"].proxied
    error_message = "The API host the apps call (Deployment.swift serverHost) must resolve, proxied, to the origin."
  }
  assert {
    condition     = alltrue([for k, _ in cloudflare_workers_route.site : !startswith(k, "api.")])
    error_message = "No Worker route on the API host: the apps' requests must reach the server."
  }
  assert {
    condition = (
      toset(keys(cloudflare_workers_route.site_zone)) == toset(["frncaa.com", "www.frncaa.com", "frnca.com", "www.frnca.com"]) &&
      alltrue([for host, r in cloudflare_workers_route.site_zone : r.pattern == "${host}/*"])
    )
    error_message = "In a zone that holds only the site, the Worker answers every address of the apex and of www."
  }
  assert {
    condition     = alltrue([for host, _ in cloudflare_workers_route.site_zone : host != "hqchat.app" && !endswith(host, ".hqchat.app")])
    error_message = "A whole-host route never sits in the API's zone: it would route the API to the site."
  }
  assert {
    condition = (
      toset(keys(cloudflare_dns_record.site_zone)) == toset(keys(cloudflare_workers_route.site_zone)) &&
      alltrue([for r in cloudflare_dns_record.site_zone : r.type == "AAAA" && r.content == "100::" && r.proxied])
    )
    error_message = "A site-only name resolves to Cloudflare and to no server: the origin's address is never published under it."
  }
  assert {
    condition = alltrue([
      for zone in ["frncaa.com", "frnca.com"] :
      cloudflare_zone_setting.site_zone["${zone}/ssl"].value == "strict" &&
      cloudflare_zone_setting.site_zone["${zone}/min_tls_version"].value == "1.3" &&
      cloudflare_zone_setting.site_zone["${zone}/0rtt"].value == "off" &&
      cloudflare_zone_setting.site_zone_security_header[zone].value.strict_transport_security.enabled &&
      cloudflare_zone_dnssec.site_zone[zone].status == "active"
    ])
    error_message = "A site-only zone gets the same TLS floor, HSTS and DNSSEC as the API's zone."
  }
  assert {
    condition     = length(cloudflare_dns_record.site_zone_caa) == 2 * length(cloudflare_dns_record.caa)
    error_message = "A site-only zone limits certificate issuance to the same CAs."
  }
  assert {
    condition     = alltrue([for role, d in digitalocean_droplet.host : jsondecode(d.user_data).role == role && length(d.ssh_keys) > 0])
    error_message = "Each droplet names its role in user data and carries the admin keys."
  }
  assert {
    condition     = alltrue([for role, d in digitalocean_droplet.host : startswith(jsondecode(d.user_data).ageIdentity, "AGE-SECRET-KEY-PQ-1${upper(role)}")])
    error_message = "Each droplet gets its own role's age identity, which its secret bundle is sealed to."
  }
  assert {
    condition     = tostring(digitalocean_reserved_ip_assignment.hqn.droplet_id) == digitalocean_droplet.host["mqtt"].id
    error_message = "The reserved IP belongs to the broker."
  }
}

run "rescue_leaves_the_zone_alone" {
  command = plan

  variables {
    environment = "rescue"
  }

  assert {
    condition     = length(cloudflare_zone_setting.this) + length(cloudflare_zone_setting.security_header) == 0 && length(cloudflare_workers_script.site) == 0
    error_message = "Only the environment that owns the zone sets its zone-wide settings and deploys the site."
  }
  assert {
    condition     = length(cloudflare_workers_route.site_zone) + length(cloudflare_dns_record.site_zone) + length(cloudflare_zone_setting.site_zone) == 0
    error_message = "An environment that does not deploy the site leaves the site's own zones alone."
  }
  assert {
    condition     = keys(cloudflare_dns_record.origin) == ["rescue.hqchat.app"]
    error_message = "The rescue origin publishes its own hostname only."
  }
  assert {
    condition     = length(cloudflare_r2_bucket.media) == 0 && !contains(keys(output.bundle.app), "media_r2_access_key_id")
    error_message = "No media bucket, token or bundle entry without a media block."
  }
  assert {
    condition = (
      length(cloudflare_workers_script.media_upload) == 0 &&
      length(cloudflare_workers_route.media_upload) == 0 &&
      !contains(keys(output.bundle.app), "media_upload_key")
    )
    error_message = "No upload Worker, route or key without a media block."
  }
}

run "no_sim_without_its_size" {
  command = plan

  variables {
    environment = "rescue"
  }

  assert {
    condition     = !contains(keys(digitalocean_droplet.host), "sim") && !contains(keys(digitalocean_tag.this), "sim")
    error_message = "An environment without sizes.sim has no sim droplet."
  }
  assert {
    condition     = length(digitalocean_firewall.sim) == 0 && length(digitalocean_database_user.sim) == 0 && length(digitalocean_database_connection_pool.sim) == 0
    error_message = "Without the sim node there is no sim firewall and no hqcat_sim login."
  }
  assert {
    condition     = [for r in digitalocean_database_firewall.pg.rule : "${r.type}:${r.value}"] == ["tag:hqchat-rescue-app"]
    error_message = "Without the sim node only the app host may reach the database."
  }
}

run "admin_ssh_sources_from_the_secret" {
  command = plan

  variables {
    environment       = "production"
    admin_ssh_sources = ["203.0.113.7/32", "2001:db8:1:2::/64"]
  }

  assert {
    condition = alltrue(flatten([
      for fw in concat([digitalocean_firewall.app], digitalocean_firewall.sim) : [
        for r in fw.inbound_rule : toset(r.source_addresses) == toset(["203.0.113.7/32", "2001:db8:1:2::/64"])
        if r.port_range == "22"
      ]
    ]))
    error_message = "With ADMIN_SSH_SOURCES set, SSH to the app and sim hosts admits those addresses only."
  }
}

# Production's media block (infra/terraform/media.tf).
run "media_bucket" {
  command = apply

  variables {
    environment = "production"
  }

  assert {
    condition     = cloudflare_r2_bucket.media[0].name == "hqchat-media" && cloudflare_r2_bucket.media[0].jurisdiction == "default"
    error_message = "The media bucket is created with no jurisdiction."
  }
  assert {
    condition = (
      cloudflare_r2_bucket_lifecycle.media[0].rules[0].enabled &&
      cloudflare_r2_bucket_lifecycle.media[0].rules[0].conditions.prefix == "" &&
      cloudflare_r2_bucket_lifecycle.media[0].rules[0].delete_objects_transition.condition.max_age == 1209600
    )
    error_message = "Every blob is deleted 14 days after upload."
  }
  assert {
    condition     = !cloudflare_r2_managed_domain.media[0].enabled
    error_message = "The bucket has no r2.dev address."
  }
  assert {
    condition     = cloudflare_r2_custom_domain.media[0].domain == "privatemedia.hqchat.app" && cloudflare_r2_custom_domain.media[0].min_tls == "1.3"
    error_message = "Blobs are served from the media domain only, over TLS 1.3."
  }
  assert {
    condition     = cloudflare_ruleset.media_headers[0].rules[0].action_parameters.headers["X-Content-Type-Options"].value == "nosniff"
    error_message = "Blobs are served with nosniff."
  }
  assert {
    condition = (
      length(cloudflare_account_token.media[0].policies) == 1 &&
      jsondecode(cloudflare_account_token.media[0].policies[0].resources) == { "com.cloudflare.edge.r2.bucket.3af5c2d5a6075c173c3df5d9f59a2e48_default_hqchat-media" = "*" }
    )
    error_message = "The server's token reaches the media bucket and nothing else."
  }
  assert {
    condition = (
      output.bundle.app.media_r2_access_key_id == "0123456789abcdef0123456789abcdef" &&
      output.bundle.app.media_r2_secret_access_key == sha256("mock-token-value") &&
      contains(keys(output.bundle.app), "database_url")
    )
    error_message = "The app bundle carries the token's S3 key pair beside its other entries."
  }
  assert {
    condition = (
      cloudflare_workers_route.media_upload[0].pattern == "privatemedia.hqchat.app/up/*" &&
      cloudflare_workers_route.media_upload[0].script == cloudflare_workers_script.media_upload[0].script_name
    )
    error_message = "The upload Worker runs on /up/* of the media domain and nowhere else: downloads stay the bucket's own."
  }
  assert {
    condition = (
      cloudflare_workers_script.media_upload[0].content == file("../workers/media-upload.mjs") &&
      cloudflare_workers_script.media_upload[0].main_module == "media-upload.mjs" &&
      [for b in cloudflare_workers_script.media_upload[0].bindings : b.bucket_name if b.type == "r2_bucket"] == ["hqchat-media"] &&
      length(cloudflare_workers_script.media_upload[0].bindings) == 2
    )
    error_message = "The upload Worker is the tested file, bound to the media bucket and to its key, and to nothing else."
  }
  assert {
    condition = (
      can(regex("^[0-9a-f]{64}$", nonsensitive(output.bundle.app.media_upload_key))) &&
      [for b in cloudflare_workers_script.media_upload[0].bindings : nonsensitive(b.text) if b.name == "UPLOAD_KEY"] == [nonsensitive(output.bundle.app.media_upload_key)]
    )
    error_message = "The server and the upload Worker hold the same 32-byte key."
  }
}


run "origin_pulls" {
  command = apply

  variables {
    environment  = "production"
    origin_pulls = "ask"
  }

  assert {
    condition     = cloudflare_authenticated_origin_pulls_settings.zone[0].enabled && cloudflare_authenticated_origin_pulls_certificate.zone[0].certificate == tls_locally_signed_cert.pull[0].cert_pem
    error_message = "With origin pulls on, the edge holds the zone's own certificate and presents it."
  }
  assert {
    condition     = !tls_locally_signed_cert.pull[0].is_ca_certificate && contains(tls_locally_signed_cert.pull[0].allowed_uses, "client_auth") && tls_locally_signed_cert.pull[0].ca_cert_pem == tls_self_signed_cert.pull_ca[0].cert_pem
    error_message = "What the edge presents is a client certificate signed by the environment's own authority, and not an authority itself."
  }
  assert {
    condition     = output.bundle.app.origin_pull_ca == tls_self_signed_cert.pull_ca[0].cert_pem && alltrue([for role in keys(output.bundle) : alltrue([for v in values(output.bundle[role]) : v != tls_private_key.pull[0].private_key_pem && v != tls_private_key.pull_ca[0].private_key_pem])])
    error_message = "The origin gets the authority's certificate to check against, and neither key."
  }
}

run "origin_pulls_need_the_zone" {
  command = plan

  variables {
    environment  = "rescue"
    origin_pulls = "require"
  }

  assert {
    condition     = length(cloudflare_authenticated_origin_pulls_certificate.zone) == 0
    error_message = "Only the environment that owns the zone changes what the edge presents."
  }
}
