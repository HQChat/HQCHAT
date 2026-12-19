# The outer layer; each host's nftables (infra/nixos/modules/firewall.nix) is
# the inner one and says the same. Rules name droplets by tag, so they hold for
# whatever droplets the environment has.
#
#   app   80/443 from Cloudflare only; 22 from the ADMIN_SSH_SOURCES secret or the
#         environment's adminSshSources, or from anywhere when neither names any (rate-limited per source and
#         key-only on the host)
#   mqtt  443 (hqn/1) from anywhere; 22 from the app host only
#   both  WireGuard from each other
#   sim   22 as the app host; no service port. Out: HTTPS (the public front
#         door, as a phone reaches it), DNS, NTP and its database pool

data "cloudflare_ip_ranges" "edge" {}

locals {
  cloudflare_ranges = concat(data.cloudflare_ip_ranges.edge.ipv4_cidr_blocks, data.cloudflare_ip_ranges.edge.ipv6_cidr_blocks)
  anywhere          = ["0.0.0.0/0", "::/0"]
  # The secret's list, else the environment file's, else anywhere.
  ssh_sources = length(var.admin_ssh_sources) > 0 ? var.admin_ssh_sources : try(local.env.adminSshSources, local.anywhere)
}

resource "digitalocean_firewall" "app" {
  name = "${local.name}-app"
  tags = [digitalocean_tag.this["app"].name]

  dynamic "inbound_rule" {
    for_each = ["80", "443"]
    content {
      protocol         = "tcp"
      port_range       = inbound_rule.value
      source_addresses = local.cloudflare_ranges
    }
  }
  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = local.ssh_sources
  }
  inbound_rule {
    protocol    = "udp"
    port_range  = "51820"
    source_tags = [digitalocean_tag.this["mqtt"].name]
  }
  inbound_rule {
    protocol         = "icmp"
    source_addresses = local.anywhere
  }

  # Outbound as the host's nftables allows it: HTTPS (APNs, Stripe, Sentry,
  # the caches), DNS, NTP, and inside the VPC the broker and the database.
  outbound_rule {
    protocol              = "tcp"
    port_range            = "443"
    destination_addresses = local.anywhere
  }
  dynamic "outbound_rule" {
    for_each = ["tcp", "udp"]
    content {
      protocol              = outbound_rule.value
      port_range            = "53"
      destination_addresses = local.anywhere
    }
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "123"
    destination_addresses = local.anywhere
  }
  outbound_rule {
    protocol         = "udp"
    port_range       = "51820"
    destination_tags = [digitalocean_tag.this["mqtt"].name]
  }
  outbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    destination_tags = [digitalocean_tag.this["mqtt"].name]
  }
  outbound_rule {
    protocol              = "tcp"
    port_range            = "25060-25061"
    destination_addresses = [local.env.vpcRange]
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = local.anywhere
  }
}

resource "digitalocean_firewall" "mqtt" {
  name = "${local.name}-mqtt"
  tags = [digitalocean_tag.this["mqtt"].name]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = local.anywhere
  }
  inbound_rule {
    protocol    = "tcp"
    port_range  = "22"
    source_tags = [digitalocean_tag.this["app"].name]
  }
  inbound_rule {
    protocol    = "udp"
    port_range  = "51820"
    source_tags = [digitalocean_tag.this["app"].name]
  }
  inbound_rule {
    protocol         = "icmp"
    source_addresses = local.anywhere
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "443"
    destination_addresses = local.anywhere
  }
  dynamic "outbound_rule" {
    for_each = ["tcp", "udp"]
    content {
      protocol              = outbound_rule.value
      port_range            = "53"
      destination_addresses = local.anywhere
    }
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "123"
    destination_addresses = local.anywhere
  }
  outbound_rule {
    protocol         = "udp"
    port_range       = "51820"
    destination_tags = [digitalocean_tag.this["app"].name]
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = local.anywhere
  }
}

resource "digitalocean_firewall" "sim" {
  count = local.sim ? 1 : 0
  name  = "${local.name}-sim"
  tags  = [digitalocean_tag.this["sim"].name]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = local.ssh_sources
  }
  inbound_rule {
    protocol         = "icmp"
    source_addresses = local.anywhere
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "443"
    destination_addresses = local.anywhere
  }
  dynamic "outbound_rule" {
    for_each = ["tcp", "udp"]
    content {
      protocol              = outbound_rule.value
      port_range            = "53"
      destination_addresses = local.anywhere
    }
  }
  outbound_rule {
    protocol              = "udp"
    port_range            = "123"
    destination_addresses = local.anywhere
  }
  outbound_rule {
    protocol              = "tcp"
    port_range            = "25061"
    destination_addresses = [local.env.vpcRange]
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = local.anywhere
  }
}
