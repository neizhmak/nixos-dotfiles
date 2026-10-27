{ config, lib, pkgs, ... }:
{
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

  # Ensure kernel module tools are available
  boot.kernelModules = [ "zram" ];
  environment.systemPackages = [ pkgs.kmod ];

  # 2. Kernel VM & cache reclaiming tuning
  boot.kernel.sysctl = {
    # Reclaim dentry/inode caches more aggressively to prevent cache bloat in WSL
    "vm.vfs_cache_pressure" = 300;

    # Flush dirty pages sooner to avoid writeback stalls on the virtual disk
    "vm.dirty_background_ratio" = 5;
    "vm.dirty_ratio" = 10;

    # With fast in-RAM zram swap, swapping cold pages frees up physical uncompressed RAM
    "vm.swappiness" = 100;

    # Critical for zram: disable multi-page clustering (designed for HDDs)
    # Allows 1-page random access, saving CPU on compression and keeping swap granular.
    "vm.page-cluster" = 0;

    # Reduce proactive compaction CPU wakeups from default 20 to 10
    "vm.compaction_proactiveness" = 10;

    # Prevent latency spikes and aggressive kswapd wakeups
    "vm.watermark_boost_factor" = 0;
    "vm.watermark_scale_factor" = 125;
  };

  # 3. Memory allocator fragmentation control (glibc)
  # Limits glibc arena creation from 96 (8 * 12 cores) down to 2,
  # drastically reducing heap fragmentation in multi-threaded processes (Python, Node, etc.)
  # and eagerly returning freed memory to the OS.
  environment.variables = {
    MALLOC_ARENA_MAX = "2";
    MALLOC_TRIM_THRESHOLD_ = "131072";
  };

  # 4. Proactive memory reclaim service & timer (cgroup v2)
  # Every 30 minutes, smoothly reclaims cold inactive pages into zram and drops stale page caches.
  systemd.services.wsl-memory-trim = {
    description = "Proactively reclaim cold memory to zram";
    serviceConfig = {
      Type = "oneshot";
      ExecStart = pkgs.writeShellScript "wsl-memory-trim" ''
        for slice in /sys/fs/cgroup/wsl.slice/wsl-workloads.slice /sys/fs/cgroup/user.slice; do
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

  # 5. Systemd journald resource bounding: prevent log file and memory buffer bloat
  services.journald.settings.Journal = {
    SystemMaxUse = "100M";
    RuntimeMaxUse = "32M";
    MaxRetentionSec = "1month";
  };

  # 6. Storage reclamation: periodic ext4 TRIM to discard freed blocks from virtual disk.
  services.fstrim.enable = true;
  systemd.services.fstrim.unitConfig.ConditionVirtualization = "";
  systemd.timers.fstrim.unitConfig.ConditionVirtualization = "";

  # 7. Disable unused background logrotate and coredump storage
  services.logrotate.enable = false;
  systemd.coredump.enable = false;

  # 8. Disable unneeded documentation generation to save disk space and build time
  documentation = {
    enable = false;
    doc.enable = false;
    info.enable = false;
    nixos.enable = false;
  };

  # Disable unneeded sound theme
  xdg.sounds.enable = false;

  # 9. Nix store auto-deduplication and automatic garbage collection
  nix = {
    settings = {
      auto-optimise-store = true;
    };
    optimise = {
      automatic = true;
      dates = [ "weekly" ];
    };
    gc = {
      automatic = true;
      dates = "weekly";
      options = "--delete-older-than 14d";
    };
  };
}
