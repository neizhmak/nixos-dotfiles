import argparse,json,subprocess,sys,time
from pathlib import Path

def main():
    p=argparse.ArgumentParser();p.add_argument('--tailscale',required=True);p.add_argument('--key-file',required=True);p.add_argument('--hostname',required=True);a=p.parse_args()
    
    # Wait up to 15 seconds if tailscaled is just starting up
    status = {}
    for _ in range(15):
        r=subprocess.run([a.tailscale,'status','--json','--peers=false'],capture_output=True,text=True,timeout=10)
        if r.returncode == 0:
            try:
                status = json.loads(r.stdout)
                state = status.get('BackendState')
                if state not in ('NoState', 'Starting', None):
                    break
            except Exception:
                pass
        time.sleep(1)

    state=status.get('BackendState')
    if state=='Running':
        print('Existing Tailscale identity preserved');return
    if state=='NeedsLogin':
        key=Path(a.key_file)
        if not key.exists():print('New Tailscale node requires enrollment. Run nixos-secrets tailscale-key or sudo tailscale up.',file=sys.stderr);return
        if key.stat().st_mode&0o077:raise RuntimeError('Tailscale auth key file must be private (mode600)')
        r=subprocess.run([a.tailscale,'up','--auth-key=file:'+str(key),'--hostname='+a.hostname],capture_output=True,text=True,timeout=60)
        if r.returncode:raise RuntimeError('Tailscale enrollment failed (auth key, expiry or tailnet policy); details omitted to protect credentials')
    elif state=='Stopped':
        r=subprocess.run([a.tailscale,'up'],capture_output=True,text=True,timeout=30)
        if r.returncode:raise RuntimeError('Stored Tailscale node did not resume; authentication may be required')
    elif state=='NeedsMachineAuth':raise RuntimeError('Approve the node in the Tailscale admin console')
    else:print('Waiting for Tailscale: '+str(state))

if __name__=='__main__':
    try:main()
    except Exception as e:print(str(e),file=sys.stderr);sys.exit(1)
