{ config, lib, pkgs, ... }:
let
  cfg = config.portable;
in {
  config = lib.mkIf (cfg.platform == "wsl") {
    # 1. In-RAM compressed zram swap for WSL2.
    # Directly manages /dev/zram0 with lzo-rle compression and priority 100,
    # keeping cold swapped pages in compressed RAM and avoiding the slow /dev/sdc disk swap.
    systemd.services.wsl-zram-swap = {
      description = "Enable compressed in-RAM zram swap for WSL";
      wantedBy = [ "multi-user.target" ];
      after = [ "local-fs.target" ];
      path = [ pkgs.kmod pkgs.util-linux pkgs.gnugrep ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = pkgs.writeShellScript "wsl-zram-start" ''
          set -euo pipefail
          ${pkgs.kmod}/bin/modprobe zram
          if [ ! -e /sys/block/zram0 ]; then
            echo "zram0 block device not found" >&2
            exit 1
          fi
          read _ kb _ < <(${pkgs.gnugrep}/bin/grep MemTotal /proc/meminfo)
          zram_bytes=$((kb * 512))

          disksize=$(cat /sys/block/zram0/disksize)
          if [ "$disksize" -eq 0 ]; then
            echo lzo-rle > /sys/block/zram0/comp_algorithm || true
            echo "$zram_bytes" > /sys/block/zram0/disksize
            ${pkgs.util-linux}/bin/mkswap -L zram0 /dev/zram0
          fi
          if ! ${pkgs.util-linux}/bin/swapon --show=NAME --noheadings | ${pkgs.gnugrep}/bin/grep -q "^/dev/zram0$"; then
            ${pkgs.util-linux}/bin/swapon -p 100 /dev/zram0
          fi
        '';
        ExecStop = pkgs.writeShellScript "wsl-zram-stop" ''
          ${pkgs.util-linux}/bin/swapoff /dev/zram0 || true
          if [ -e /sys/block/zram0/reset ]; then
            echo 1 > /sys/block/zram0/reset || true
          fi
        '';
      };
    };

    boot.kernelModules = [ "zram" ];
    environment.systemPackages = [ pkgs.kmod ];

    # 2. Kernel VM & cache reclaiming tuning for WSL2 virtual disk + zram
    boot.kernel.sysctl = {
      "vm.vfs_cache_pressure" = 300;
      "vm.dirty_background_ratio" = 5;
      "vm.dirty_ratio" = 10;
      "vm.swappiness" = 100;
      "vm.page-cluster" = 0;
      "vm.compaction_proactiveness" = 10;
      "vm.watermark_boost_factor" = 0;
      "vm.watermark_scale_factor" = 125;
    };

    # 3. Memory allocator fragmentation control (glibc)
    environment.variables = {
      MALLOC_ARENA_MAX = "2";
      MALLOC_TRIM_THRESHOLD_ = "131072";
    };

    # 4. Proactive memory reclaim service & timer (cgroup v2)
    systemd.services.wsl-memory-trim = {
      description = "Proactively reclaim cold memory to zram";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = pkgs.writeShellScript "wsl-memory-trim" ''
          for slice in /sys/fs/cgroup/user.slice; do
            if [ -w "$slice/memory.reclaim" ]; then
              echo 250M > "$slice/memory.reclaim" 2>/dev/null || true
            fi
          done
        '';
      };
    };
    systemd.timers.wsl-memory-trim = {
      description = "Periodic proactive memory reclamation timer";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "10min";
        OnUnitInactiveSec = "30min";
        AccuracySec = "2min";
        Unit = "wsl-memory-trim.service";
      };
    };
  };
}
