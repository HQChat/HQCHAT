# Both roles on two VMs joined by WireGuard: the real host modules, firewall and
# listeners, with a local PostgreSQL standing in for the managed cluster. What
# netconf and the secret bundle deliver on a droplet is written directly there.
#
# A third VM, `sim`, boots the way a droplet does: with no address of its own,
# through netconf, against `platform`, which stands in for DigitalOcean's
# metadata service and resolver. It has the sim role, whose way out is the
# narrowest. Every key and password here is a throwaway.
#
#   nix build .#checks.x86_64-linux.stack -L      # needs KVM
{
  pkgs,
  lib,
  config,
  ...
}:
let
  keys = {
    app = {
      private = "6H622m3RcR/ZuhEFzFnxHCvMBkYov/lhOSxpN2/twHQ=";
      public = "fa7PZr4RzdwzCPU6clA3JbtX7Ueav6v1QqkMIEDAYFQ=";
    };
    mqtt = {
      private = "0MfwnGJzt3lXqBBBUrl8YuuuG2AM1rUjmXIEVbBHsGQ=";
      public = "vaKCHaA+kdymfC/LGlvow/3Z1BNYRkHg4Jnhjt1s7w8=";
    };
  };
  apiSecret = "test-emqx-api-secret-0123456789abcdef";
  dbUrl = "postgresql://hqcat@127.0.0.1:5432/hqcat";

  # The framework numbers the VMs by name: `platform` and `sim` sort after
  # these two and leave their addresses as they are.
  addr = {
    app = "192.168.1.1";
    mqtt = "192.168.1.2";
    platform = config.nodes.platform.networking.primaryIPAddress;
    # What the metadata service hands the droplet; no VM has it until then.
    sim = "192.168.1.50";
  };

  # The MAC the framework gives the droplet's one card, on VLAN 1.
  simMac = lib.toLower (
    (import (pkgs.path + "/nixos/lib/qemu-common.nix") { inherit (pkgs) lib stdenv; }).qemuNicMac 1
      config.nodes.sim.virtualisation.test.nodeNumber
  );

  # DigitalOcean's /metadata/v1.json, as far as netconf reads it. The resolver
  # it names sits inside the VPC range, as DigitalOcean's does.
  metadataRoot = pkgs.writeTextDir "metadata/v1.json" (
    builtins.toJSON {
      interfaces.public = [
        {
          mac = simMac;
          ipv4 = {
            ip_address = addr.sim;
            netmask = "255.255.255.0";
            gateway = "192.168.1.254";
          };
        }
      ];
      dns.nameservers = [ addr.platform ];
      user_data = builtins.toJSON { role = "sim"; };
    }
  );

  environment = lib.importJSON ../../environments/production.json // {
    domain = "test.invalid";
    siteDomains = [ ];
    vpcRange = "192.168.1.0/24";
    sentryDsn = "";
    donations = null;
    # No R2 here: media stays off rather than half configured.
    media = null;
    apns = {
      keyId = "";
      teamId = "";
      topicIos = "";
      topicMacos = "";
    };
  };

  secret = name: value: {
    "hqcat/secrets/${name}" = {
      text = value;
      mode = "0600";
    };
  };

  common =
    role:
    { ... }:
    {
      imports = [
        ../modules/roles.nix
        ../admin.nix
      ];
      hqcat = {
        inherit role environment;
      };
      networking.useNetworkd = true;
      virtualisation.memorySize = 2048;
      virtualisation.cores = 2;

      systemd.services.hqcat-host-env = {
        wantedBy = [ "multi-user.target" ];
        before = [ "hqcat-wireguard.service" ];
        serviceConfig.Type = "oneshot";
        script = "mkdir -p /run/hqcat && echo ROLE=${role} > /run/hqcat/host.env";
      };

      systemd.timers.hqcat-host-agent.enable = false;
      systemd.timers.hqcat-secrets-sync.enable = false;
      systemd.timers.cloudflare-ips-refresh.enable = false;

      environment.systemPackages = [ pkgs.netcat-openbsd ];
      environment.etc =
        secret "emqx_api_secret" apiSecret
        // secret "wireguard" (
          builtins.toJSON {
            privateKey = keys.${role}.private;
            peerPublicKey = if role == "app" then keys.mqtt.public else keys.app.public;
            peerEndpoint = if role == "app" then addr.mqtt else addr.app;
          }
        );
    };
in
{
  name = "hqcat-stack";

  nodes.app =
    { ... }:
    {
      imports = [ (common "app") ];

      services.postgresql = {
        enable = true;
        package = pkgs.postgresql_17;
        ensureDatabases = [ "hqcat" ];
        ensureUsers = [
          {
            name = "hqcat";
            ensureDBOwnership = true;
            ensureClauses.superuser = true;
          }
          { name = "app"; }
        ];
        authentication = lib.mkForce ''
          local all all trust
          host  all all 127.0.0.1/32 trust
        '';
      };
      systemd.services.hqcat-db-migrate = {
        after = [ "postgresql.service" ];
        requires = [ "postgresql.service" ];
      };

      environment.etc = secret "database_url" dbUrl // secret "database_url_direct" dbUrl;
    };

  nodes.mqtt =
    { lib, ... }:
    {
      imports = [ (common "mqtt") ];
      fileSystems."/var/lib/emqx" = lib.mkForce {
        device = "tmpfs";
        fsType = "tmpfs";
        options = [ "mode=0750" ];
      };
    };

  nodes.platform = {
    virtualisation.memorySize = 512;
    networking.interfaces.eth1.ipv4.addresses = [
      {
        address = "169.254.169.254";
        prefixLength = 16;
      }
    ];
    networking.firewall.allowedTCPPorts = [
      53
      80
    ];
    systemd.services.metadata = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig.ExecStart = "${lib.getExe pkgs.python3} -m http.server 80 --directory ${metadataRoot}";
    };
    # Something listening where the resolver is.
    systemd.services.resolver = {
      wantedBy = [ "multi-user.target" ];
      serviceConfig.ExecStart = "${pkgs.netcat-openbsd}/bin/nc -lk 53";
    };
  };

  nodes.sim =
    { lib, ... }:
    {
      imports = [
        ../modules/roles.nix
        ../modules/netconf.nix
        ../admin.nix
      ];
      hqcat = {
        role = "sim";
        inherit environment;
      };
      # One card, like a droplet's public one, with no address from the
      # framework and no user-mode card beside it: every address is netconf's.
      virtualisation.interfaces.ens3.vlan = 1;
      virtualisation.qemu.networkingOptions = lib.mkForce [ ];
      virtualisation.memorySize = 1024;

      systemd.timers.hqcat-host-agent.enable = false;
      systemd.timers.hqcat-secrets-sync.enable = false;
      systemd.timers.cloudflare-ips-refresh.enable = false;

      environment.systemPackages = [ pkgs.netcat-openbsd ];
    };

  testScript = ''
    import json

    # `sim` starts further down, once the metadata service answers.
    app.start()
    mqtt.start()
    platform.start()

    with subtest("the broker comes up"):
        mqtt.wait_for_unit("podman-emqx.service")
        mqtt.wait_until_succeeds("podman exec emqx emqx ctl status", timeout=300)

    def wg_diagnostics():
        for m in (app, mqtt):
            print(m.execute(
                "wg show; ip -br addr; networkctl --no-pager status wg0; "
                "journalctl --no-pager -b -u systemd-networkd -u hqcat-wg-key | tail -30; "
                "nft list chain inet filter input"
            )[1])

    with subtest("the WireGuard link carries both directions"):
        try:
            app.wait_until_succeeds("ping -c1 -W2 10.200.0.2", timeout=120)
            mqtt.succeed("ping -c1 -W2 10.200.0.1")
        except Exception:
            wg_diagnostics()
            raise

    with subtest("the app services migrate and answer"):
        app.wait_for_unit("hqcat-db-migrate.service")
        app.wait_until_succeeds("curl -fsS 127.0.0.1:8090/health", timeout=240)

    # `emqx ctl status` passes once the node runs; the admin listener and the
    # bootstrapped API key come up a moment later.
    with subtest("the admin API answers the key over wg, and nothing else"):
        app.wait_until_succeeds(
            "curl -fsS -u hqcat-svc:${apiSecret} http://10.200.0.2:18083/api/v5/nodes | grep -q running",
            timeout=120,
        )
        app.fail("curl -fsS -o /dev/null -u hqcat-svc:wrong http://10.200.0.2:18083/api/v5/nodes")

    with subtest("clients get through auth's hooks over wg"):
        app.wait_until_succeeds("journalctl -u hqcat-server | grep -q 'push. connected to EMQX'", timeout=240)
        app.wait_until_succeeds("journalctl -u hqcat-bot | grep -q 'connected to the broker'", timeout=300)

    with subtest("nginx's /mqtt reaches the broker"):
        out = app.succeed(
            "curl -sk --http1.1 -o /dev/null -w '%{http_code}' https://127.0.0.1/mqtt -H 'Host: test.invalid' "
            "-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' "
            "-H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: mqtt' --max-time 5 || true"
        )
        assert out.strip() == "101", f"expected a WebSocket upgrade through nginx, got {out!r}"

    with subtest("hqn/1: noise-gw on the broker's one public port"):
        mqtt.succeed(
            "${lib.getExe' pkgs.hqcat-server "hqcat-noise-gw-keys"} --key-id 1 "
            "--secret /etc/hqcat/secrets/noise_keys --public /root/noise_public.json"
        )
        mqtt.succeed("systemctl start hqcat-noise-gw")
        mqtt.wait_until_succeeds("curl -fsS 127.0.0.1:8081/health", timeout=60)
        app.succeed("curl -fsS http://10.200.0.2:8081/keys | grep -q keyId")
        app.succeed("nc -z -w3 ${addr.mqtt} 443")

    with subtest("nginx's /hqn reaches noise-gw's WebSocket"):
        out = app.succeed(
            "curl -sk --http1.1 -o /dev/null -w '%{http_code}' https://127.0.0.1/hqn -H 'Host: test.invalid' "
            "-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' "
            "-H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Sec-WebSocket-Protocol: mqtt' --max-time 5 || true"
        )
        assert out.strip() == "101", f"expected a WebSocket upgrade through nginx to the gateway, got {out!r}"

    with subtest("the hide carrier: nginx hands the path's POST requests to noise-gw, and only those"):
        def refusals():
            health = json.loads(mqtt.succeed("curl -fsS 127.0.0.1:8081/health"))
            return sum(health["hide"]["refused"].values())

        def answer(path, post):
            body = "-X POST -H 'Content-Type: application/octet-stream' --data-binary 'not an opening' " if post else ""
            return app.succeed(
                f"curl -sk https://127.0.0.1{path} -H 'Host: test.invalid' {body}"
                "-w '\\n%{http_code}' --max-time 5"
            )

        assert refusals() == 0
        # What cannot be authenticated gets the API's answer to an unknown path.
        assert answer("${environment.hidePath}", True) == answer("/no-such-path", True)
        assert refusals() == 1, "the gateway never saw the request"
        # Any other method is the API's own.
        assert answer("${environment.hidePath}", False) == answer("/no-such-path", False)
        assert refusals() == 1, "a GET reached the gateway"
        # A burst the API's zone would turn away reaches the gateway whole.
        refused = answer("/no-such-path", True).split()[-1]
        codes = app.succeed(
            "seq 100 | xargs -P 100 -I{} curl -sk -o /dev/null -w '%{http_code}\\n' -X POST "
            "https://127.0.0.1${environment.hidePath} -H 'Host: test.invalid' --data-binary x --max-time 20"
        ).split()
        assert codes == [refused] * 100, f"a burst was not let through: {sorted(set(codes))}"
        assert refusals() == 101, "part of the burst never reached the gateway"
        # The server passes the gateway's description on to clients.
        app.wait_until_succeeds(
            "curl -fsS 127.0.0.1:8090/auth/transport | grep -q '\"path\":\"${environment.hidePath}\"'",
            timeout=60,
        )

    with subtest("nothing of the broker's is reachable outside wg"):
        for port in (1883, 1884, 8083, 8084, 8085, 18083, 4370, 5369, 8081):
            app.fail(f"nc -z -w3 ${addr.mqtt} {port}")
        mqtt.fail("nc -z -w3 ${addr.app} 8090")

    def listeners(machine):
        return [l.split()[3] for l in machine.succeed("ss -ltnH").strip().splitlines()]

    def loopback(host):
        return host.startswith("127.") or host.startswith("[::1]")

    with subtest("the broker listens only on loopback, wg, and 443"):
        for a in listeners(mqtt):
            host, port = a.rsplit(":", 1)
            ok = (
                loopback(host)
                or host == "10.200.0.2"
                or port == "443"
                or port == "22"
                or port == "4370"
            )
            assert ok, f"unexpected listener on the broker: {a}"

    with subtest("the app host listens only on loopback, wg:8090, nginx and postgres"):
        for a in listeners(app):
            host, port = a.rsplit(":", 1)
            ok = (
                loopback(host)
                or (host == "10.200.0.1" and port == "8090")
                or port in ("80", "443", "22")
            )
            assert ok, f"unexpected listener on the app host: {a}"

    with subtest("the admin dashboard answers root on its socket, and no one else"):
        sock = "/run/hqcat-admin/admin.sock"
        app.wait_for_unit("hqcat-admin.service")
        app.wait_until_succeeds(f"test -S {sock}", timeout=60)
        app.succeed(
            f"curl -fsS --unix-socket {sock} -H 'Host: 127.0.0.1:8082' http://127.0.0.1:8082/users"
            " | grep -q 'hqchat admin'"
        )
        # Another user (any other service) cannot open the socket.
        app.fail(f"runuser -u nobody -- curl -fsS --unix-socket {sock} http://127.0.0.1:8082/users")
        # A page that rebinds a name to the tunnel is refused.
        app.fail(f"curl -fsS --unix-socket {sock} -H 'Host: evil.example' http://evil.example/users")

    with subtest("each closure's own health check passes"):
        app.succeed("hqcat-health-check")
        mqtt.succeed("hqcat-health-check")

    with subtest("the log review reads the journal and auditd"):
        for machine in (app, mqtt):
            # A test VM boots without the system profile every real host has,
            # so the audit rules (hardening.nix) stop at its watch until it exists.
            machine.succeed("mkdir -p /nix/var/nix/profiles && systemctl restart audit-rules-nixos")
            out = machine.succeed("hqcat-log-review --since '1 hour ago'")
            assert "Errors by unit" in out, out
            assert "Changes auditd watched" in out, out
            assert "hqcat-secrets:" in out, out
            assert "Units failed now" in out, out

    def netconf_diagnostics():
        print(sim.execute(
            "ip -br addr; ls -l /run/systemd/network; networkctl --no-pager list; "
            "journalctl --no-pager -b -u hqcat-netconf -u systemd-networkd | tail -40"
        )[1])

    with subtest("a droplet boots into the addresses the metadata service gives it"):
        platform.wait_for_open_port(80)
        sim.start()
        try:
            sim.wait_for_unit("hqcat-netconf.service")
            sim.wait_until_succeeds("ip -4 -br addr | grep -qF ${addr.sim}/24", timeout=60)
            platform.wait_until_succeeds("ping -c1 -W2 ${addr.sim}", timeout=30)
        except Exception:
            netconf_diagnostics()
            raise
        sim.succeed("grep -qx ROLE=sim /run/hqcat/host.env")

    with subtest("the sim node reaches its resolver in the VPC, and nothing else there"):
        sim.succeed("nc -z -w3 ${addr.platform} 53")
        sim.fail("nc -z -w3 ${addr.platform} 80")
  '';
}
