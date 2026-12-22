import json,subprocess,sys,time,ipaddress

def desired_config(dns_name,backend,https_port=443,extra_routes=None):
    host=dns_name.rstrip('.')
    if not host or not host.endswith('.ts.net'):
        raise RuntimeError('Tailscale has not assigned a MagicDNS HTTPS name yet')
    
    routes = []
    if isinstance(backend, list):
        routes = list(backend)
    elif backend:
        routes = [(backend, int(https_port))]
    if extra_routes:
        routes.extend(extra_routes)

    tcp = {}
    web = {}
    allow_funnel = {}
    for route in routes:
        b, p = route[0], int(route[1])
        path = route[2] if len(route) > 2 else '/'
        key = f'{host}:{p}'
        tcp[str(p)] = {'HTTPS': True}
        web.setdefault(key, {'Handlers': {}})['Handlers'][path] = {'Proxy': b}
        allow_funnel[key] = True

    return {'TCP': tcp, 'Web': web, 'AllowFunnel': allow_funnel}

def normalized_config(config):
    return {k:v for k,v in config.items() if v not in (None,{},[],False)}

def tail_ip(status):
    for address in status.get('TailscaleIPs',[]):
        ip=ipaddress.ip_address(address)
        if ip.version==4 and ip in ipaddress.ip_network('100.64.0.0/10'):
            return address
    raise RuntimeError('Tailscale IPv4 is not ready')

def run(ts,args,timeout=30):
    proc=subprocess.run([ts,*args],capture_output=True,text=True,timeout=timeout)
    if proc.returncode:
        raise RuntimeError(f'Tailscale command failed: {args[:2]}: {proc.stderr.strip()}')
    return proc.stdout

def node_status(ts):
    status=json.loads(run(ts,['status','--json','--peers=false'],timeout=10))
    if not isinstance(status,dict):
        raise RuntimeError('Tailscale returned an invalid status object')
    return status

def node_dns(status):
    own=status.get('Self')
    if not isinstance(own,dict):
        raise RuntimeError('Tailscale has not assigned this node details yet')
    if own.get('Expired'):
        raise RuntimeError('Tailscale node key expired; reauthenticate this installation')
    name=own.get('DNSName')
    if not isinstance(name,str):
        raise RuntimeError('Tailscale has not assigned a MagicDNS HTTPS name yet')
    return name

def serve_status(ts):
    result=json.loads(run(ts,['funnel','status','--json'],timeout=10) or '{}')
    if result is None:
        return {}
    if not isinstance(result,dict):
        raise RuntimeError('Tailscale returned an invalid Serve configuration')
    return result

def reconcile(ts,backend,https_port=443,extra_routes=None):
    status=node_status(ts)
    if status.get('BackendState')!='Running':
        print('Funnel pending: Tailscale needs network or tailnet authentication',flush=True)
        return
    dns_name=node_dns(status)
    wanted=desired_config(dns_name,backend,https_port,extra_routes=extra_routes)
    existing=serve_status(ts)
    routes = list(backend) if isinstance(backend, list) else [(backend, int(https_port))] + (extra_routes or [])
    if normalized_config(existing)!=wanted:
        if existing.get('Services') or existing.get('Foreground'):
            raise RuntimeError('Unrelated Serve services or foreground handlers exist; refusing destructive reset')
        print('Reconciling exclusively owned node Funnel configuration',flush=True)
        # Exclusive node routing ownership is required. Do not change login/node keys.
        run(ts,['serve','reset'],timeout=15)
        for route in routes:
            b, p = route[0], int(route[1])
            path = route[2] if len(route) > 2 else '/'
            run(ts,['funnel','--bg','--yes',f'--https={p}',f'--set-path={path}',b],timeout=45)
        # A node rename may race with reconciliation. Verify its current name,
        # not the stale name captured before CLI commands. The timer retries drift.
        current=node_status(ts)
        if current.get('BackendState')!='Running':
            raise RuntimeError('Tailscale stopped during Funnel reconciliation; retry pending')
        dns_name=node_dns(current)
        wanted=desired_config(dns_name,backend,https_port,extra_routes=extra_routes)
        if normalized_config(serve_status(ts))!=wanted:
            raise RuntimeError('Funnel postcondition failed; check hostname and tailnet HTTPS/Funnel permission')
    for route in routes:
        b, p = route[0], int(route[1])
        path = route[2] if len(route) > 2 else '/'
        suffix = f':{p}' if p != 443 else ''
        print(f'Funnel verified: https://{dns_name.rstrip(".")}{suffix}{path}',flush=True)

if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser();parser.add_argument('--tailscale',required=True)
    sub=parser.add_subparsers(dest='command',required=True)
    funnel=sub.add_parser('funnel');funnel.add_argument('--backend',required=True);funnel.add_argument('--https-port',type=int,default=443)
    funnel.add_argument('--route',action='append',nargs='+',metavar='ROUTE',default=[])
    args=parser.parse_args()
    extra=[(r[0], int(r[1]), (r[2] if len(r) > 2 else '/')) for r in args.route]
    try:
        reconcile(args.tailscale,args.backend,args.https_port,extra_routes=extra)
    except Exception as exc:
        print(str(exc),file=sys.stderr);sys.exit(1)
