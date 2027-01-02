# The app host's only public listener: TLS with the Cloudflare Origin certificate,
# per-IP rate limits keyed on CF-Connecting-IP, and routing to the services and
# to the broker's WebSocket listener over WireGuard.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.hqcat;
  env = cfg.environment;
  cf = import ./cloudflare-ips.nix;
  wg = cfg.wg.addresses;
  certDir = "/etc/ssl/cloudflare";

  # Whether the edge shows this origin a certificate of its own, and what the
  # origin does about it (infra/terraform/cloudflare.tf): "off", "ask" (the
  # server's journal counts the requests that came without one) or "require".
  originPulls = env.cloudflare.originPulls or "off";
  pullCa = "${certDir}/origin-pull-ca.pem";

  fwd = ''
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    # What this host made of the edge's certificate; never a caller's word for it.
    proxy_set_header X-Edge-Cert ${if originPulls == "off" then "\"\"" else "$ssl_client_verify"};
  '';

  upstream = "http://127.0.0.1:8090";

  # The hide carrier's path (docs/architecture/hide-transport.md), in an
  # environment that runs one.
  hidePath = env.hidePath or null;

  apiPaths = [
    "/friends"
    "/username"
    "/users"
    "/push"
    "/account"
    "/stripe"
    "/supporters"
  ];
  apiLocation = {
    proxyPass = upstream;
    extraConfig = ''
      limit_req zone=api burst=40 nodelay;
      ${fwd}
    '';
  };
in
lib.mkIf (cfg.role == "app") {
  assertions = [
    {
      assertion = builtins.elem originPulls [
        "off"
        "ask"
        "require"
      ];
      message = "cloudflare.originPulls is off, ask or require";
    }
  ];

  services.nginx = {
    enable = true;
    recommendedOptimisation = true;
    recommendedTlsSettings = false;
    # No version in headers or error pages. The module writes the directive
    # itself: a second one in the config below fails nginx's config test.
    serverTokens = false;

    commonHttpConfig = ''
      limit_req_zone $binary_remote_addr zone=api:10m rate=20r/s;
      map $request_method $checkout_limit_key {
          POST    $binary_remote_addr;
          default "";
      }
      limit_req_zone $checkout_limit_key zone=checkout:10m rate=10r/m;
      # The broker's WebSocket: a client opens one connection and keeps it, and
      # every opening costs the auth service a database lookup.
      limit_req_zone $binary_remote_addr zone=mqtt:10m rate=2r/s;
      limit_conn_zone $binary_remote_addr zone=mqtt_conn:10m;
      # A report with a file in it is tens of megabytes, which this host
      # holds on disk until the whole body is here: two at a time per address.
      limit_conn_zone $binary_remote_addr zone=report_conn:1m;
      ${lib.optionalString (hidePath != null) ''
        # The hide carrier: a phone makes its requests in bursts, several at
        # once, so its zone lets a burst through that the API's would refuse.
        limit_req_zone $binary_remote_addr zone=hide:10m rate=40r/s;
        # The path's POST requests are the gateway's, and every other method
        # the API's, whose answer to them is the one it gives an unknown path.
        upstream hide_gateway { server ${wg.mqtt}:8085; }
        upstream hide_api { server 127.0.0.1:8090; }
        map $request_method $hide_upstream {
            POST    hide_gateway;
            default hide_api;
        }
      ''}

      ${lib.concatMapStringsSep "\n" (r: "set_real_ip_from ${r};") (cf.v4 ++ cf.v6)}
      real_ip_header CF-Connecting-IP;
    '';

    virtualHosts.${env.domain} = {
      forceSSL = true;
      serverAliases = env.siteDomains ++ lib.optional (env ? apiHost) env.apiHost;
      sslCertificate = "${certDir}/origin.pem";
      sslCertificateKey = "${certDir}/origin.key";

      extraConfig = ''
        # Only Cloudflare connects here, and it speaks TLS 1.3 with the hybrid
        # post-quantum group to origins; X25519 alone stays as its fallback.
        ssl_protocols TLSv1.3;
        ssl_ecdh_curve X25519MLKEM768:X25519;
        ssl_prefer_server_ciphers off;
        ${lib.optionalString (originPulls != "off") ''
          ssl_client_certificate ${pullCa};
          # "ask" turns nobody away: a certificate this host cannot verify
          # is recorded as failed and the request goes on.
          ssl_verify_client ${if originPulls == "require" then "on" else "optional_no_ca"};
          ssl_verify_depth 1;
        ''}
        client_max_body_size 1m;
        add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header X-Frame-Options "DENY" always;
        add_header Referrer-Policy "no-referrer" always;
      '';

      locations = {
        "/mqtt" = {
          proxyPass = "http://${wg.mqtt}:8083";
          proxyWebsockets = true;
          extraConfig = ''
            limit_req zone=mqtt burst=20 nodelay;
            limit_conn mqtt_conn 50;
            ${fwd}
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
          '';
        };

        # hqn/1 inside a WebSocket, for a client whose network lets no raw
        # TCP through: sealed frames to noise-gw, where /mqtt carries MQTT
        # that this host and the CDN before it could read.
        "/hqn" = {
          proxyPass = "http://${wg.mqtt}:8084";
          proxyWebsockets = true;
          extraConfig = ''
            limit_req zone=mqtt burst=20 nodelay;
            limit_conn mqtt_conn 50;
            ${fwd}
            proxy_read_timeout 3600s;
            proxy_send_timeout 3600s;
          '';
        };

        "/auth/" = {
          proxyPass = upstream;
          extraConfig = ''
            limit_req zone=api burst=40 nodelay;
            ${fwd}
          '';
        };

        "/donate" = {
          proxyPass = upstream;
          extraConfig = ''
            limit_req zone=api burst=40 nodelay;
            limit_req zone=checkout burst=3 nodelay;
            ${fwd}
          '';
        };

        # A report can hand in one sealed file (64 MiB, base64 in JSON); the
        # server checks its daily limit before it reads the body, and reads
        # one such body at a time.
        "= /report" = apiLocation // {
          extraConfig = apiLocation.extraConfig + ''
            client_max_body_size 90m;
            limit_conn report_conn 2;
          '';
        };

        "/" = apiLocation;
      }
      // lib.optionalAttrs (hidePath != null) {
        # hqh/1: one MQTT stream across the bodies of POST requests, sealed
        # for noise-gw. Bodies stay under the size this host allows any
        # request (the gateway refuses what is over its own bound, the way
        # the API answers an unknown path); a request the gateway holds for
        # something to send is answered within its bound of 60 seconds.
        "= ${hidePath}" = {
          proxyPass = "http://$hide_upstream";
          extraConfig = ''
            limit_req zone=hide burst=160 nodelay;
            ${fwd}
            proxy_buffering off;
            client_body_buffer_size 256k;
            proxy_read_timeout 90s;
          '';
        };
      }
      // lib.genAttrs apiPaths (_: apiLocation);
    };
  };

  users.users.nginx.extraGroups = [ "ssl-cert" ];
  users.groups.ssl-cert = { };

  systemd.tmpfiles.rules = [
    "d ${certDir} 0750 root ssl-cert -"
    "z ${certDir}/origin.pem 0644 root ssl-cert -"
    "z ${certDir}/origin.key 0640 root ssl-cert -"
  ];

  # Installs the Cloudflare origin certificate from the secret bundle, or a
  # self-signed placeholder until it arrives (Cloudflare then answers 526).
  systemd.services.hqcat-origin-cert = {
    description = "Install the origin TLS certificate for nginx";
    wantedBy = [ "multi-user.target" ];
    before = [ "nginx.service" ];
    requiredBy = [ "nginx.service" ];
    serviceConfig = cfg.rootService // {
      Type = "oneshot";
      RemainAfterExit = true;
      ReadWritePaths = [ certDir ];
      # Hands the files to the ssl-cert group, which root is not in.
      CapabilityBoundingSet = [ "CAP_CHOWN" ];
    };
    path = with pkgs; [
      openssl
      coreutils
    ];
    script = ''
      set -euo pipefail
      mkdir -p ${certDir}
      if [ -s ${cfg.secretsDir}/origin_cert ] && [ -s ${cfg.secretsDir}/origin_key ]; then
        install -m 0644 -g ssl-cert ${cfg.secretsDir}/origin_cert ${certDir}/origin.pem
        install -m 0640 -g ssl-cert ${cfg.secretsDir}/origin_key ${certDir}/origin.key
      elif [ ! -s ${certDir}/origin.pem ] || [ ! -s ${certDir}/origin.key ]; then
        echo "no origin certificate yet: generating a self-signed placeholder"
        openssl req -x509 -nodes -newkey rsa:2048 -days 30 -subj "/CN=${env.domain}" \
          -keyout ${certDir}/origin.key -out ${certDir}/origin.pem 2>/dev/null
        chown root:ssl-cert ${certDir}/origin.pem ${certDir}/origin.key
        chmod 0644 ${certDir}/origin.pem
        chmod 0640 ${certDir}/origin.key
      fi
      ${lib.optionalString (originPulls != "off") ''
        # The authority the edge's certificate is checked against. Until the
        # bundle has it, one nobody holds a certificate from: nginx starts,
        # and no request counts as the edge's.
        if [ -s ${cfg.secretsDir}/origin_pull_ca ]; then
          install -m 0644 -g ssl-cert ${cfg.secretsDir}/origin_pull_ca ${pullCa}
        elif [ ! -s ${pullCa} ]; then
          echo "no origin-pull authority yet: generating a placeholder"
          openssl req -x509 -nodes -newkey rsa:2048 -days 30 -subj "/CN=placeholder" \
            -addext "basicConstraints=critical,CA:TRUE" -keyout /dev/null -out ${pullCa} 2>/dev/null
          chown root:ssl-cert ${pullCa}
          chmod 0644 ${pullCa}
        fi
      ''}
    '';
  };
}
