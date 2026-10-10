import argparse,getpass,json,os,secrets,stat,sys,datetime,subprocess
from pathlib import Path

def ensure_code_config(path,port):
    p=Path(path);p.parent.mkdir(parents=True,exist_ok=True)
    if p.exists():
        if p.is_symlink():raise RuntimeError('Refusing a symlink as a credential file')
        p.chmod(0o600)
        print('Existing code-server credential file preserved',flush=True)
        return
    doc={'bind-addr':f'127.0.0.1:{port}','auth':'password','password':secrets.token_urlsafe(32),'cert':False}
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:json.dump(doc,f,indent=2);f.write('\n')
    print('Created a private initial password; use nixos-secrets code-password to view or change it',flush=True)

def code_password(path):
    # Existing file is YAML; full parser is a Nix-declared dependency, not a host pip install.
    import yaml
    p=Path(path)
    if not p.is_file():raise RuntimeError('Code-server secret file is not initialized')
    doc=yaml.safe_load(p.read_text()) or {}
    if not doc.get('password'):raise RuntimeError('No plaintext password; use code-password --set')
    print(doc['password'])

def set_code_password(path,read_stdin=False):
    import yaml
    p=Path(path)
    if read_stdin:password=sys.stdin.readline().rstrip('\n')
    else:
        password=getpass.getpass('New code-server password: ')
        if password!=getpass.getpass('Repeat password: '):raise RuntimeError('Passwords do not match')
    if len(password)<12:raise RuntimeError('Use at least 12 characters for an internet-facing editor')
    old=p.read_bytes() if p.exists() else b''
    doc=yaml.safe_load(old) if old else {};doc=doc or {}
    doc['auth']='password';doc['password']=password
    # This is an explicit password rotation; keep old credentials in a private backup.
    doc.pop('hashed-password',None)
    p.parent.mkdir(parents=True,exist_ok=True)
    if old:
        backups=p.parent/'password-backups';backups.mkdir(mode=0o700,exist_ok=True)
        backup=backups/('config-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.yaml')
        fd=os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'wb') as f:f.write(old)
    tmp=p.with_name(p.name+'.new')
    fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:yaml.safe_dump(doc,f,sort_keys=False)
    os.replace(tmp,p)
    print('Password saved privately. Restart code-server.service to apply it.',flush=True)

def ensure_openscience_password(path, initial_password=None):
    p=Path(path);p.parent.mkdir(parents=True,exist_ok=True)
    if p.exists():
        if p.is_symlink():raise RuntimeError('Refusing a symlink as a credential file')
        p.chmod(0o600)
        print('Existing OpenScience password file preserved',flush=True)
        return
    pwd = initial_password if initial_password else secrets.token_urlsafe(24)
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:f.write(pwd.strip() + '\n')
    print('Created private initial OpenScience password; use nixos-secrets openscience-password to view or change it',flush=True)

def openscience_password(path):
    p=Path(path)
    if not p.is_file():raise RuntimeError('OpenScience password file is not initialized')
    pwd = p.read_text().strip()
    if not pwd:raise RuntimeError('OpenScience password file is empty; use nixos-secrets openscience-password --set')
    print(pwd)

def set_openscience_password(path,read_stdin=False):
    p=Path(path)
    if read_stdin:password=sys.stdin.readline().rstrip('\n')
    else:
        password=getpass.getpass('New OpenScience password: ')
        if password!=getpass.getpass('Repeat password: '):raise RuntimeError('Passwords do not match')
    if len(password)<6:raise RuntimeError('Use at least 6 characters for OpenScience password')
    old=p.read_bytes() if p.exists() else b''
    p.parent.mkdir(parents=True,exist_ok=True)
    if old:
        backups=p.parent/'password-backups';backups.mkdir(mode=0o700,exist_ok=True)
        backup=backups/('password-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.txt')
        fd=os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'wb') as f:f.write(old)
    tmp=p.with_name(p.name+'.new')
    fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:f.write(password.strip() + '\n')
    os.replace(tmp,p)
    print('OpenScience password saved privately.',flush=True)
    try:
        subprocess.run(['systemctl', 'restart', 'openscience-proxy.service'], check=False, capture_output=True)
        print('Restarted openscience-proxy.service.',flush=True)
    except Exception:
        pass

def ensure_studio_password(path, initial_password=None):
    p=Path(path);p.parent.mkdir(parents=True,exist_ok=True)
    if p.exists():
        if p.is_symlink():raise RuntimeError('Refusing a symlink as a credential file')
        p.chmod(0o600)
        print('Existing Prime Agent Studio password file preserved',flush=True)
        return
    pwd = initial_password if initial_password else secrets.token_urlsafe(24)
    fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:f.write(pwd.strip() + '\n')
    print('Created private initial Prime Agent Studio password; use nixos-secrets studio-password to view or change it',flush=True)

def studio_password(path):
    p=Path(path)
    if not p.is_file():raise RuntimeError('Prime Agent Studio password file is not initialized')
    pwd = p.read_text().strip()
    if not pwd:raise RuntimeError('Prime Agent Studio password file is empty; use nixos-secrets studio-password --set')
    print(pwd)

def set_studio_password(path,read_stdin=False):
    p=Path(path)
    if read_stdin:password=sys.stdin.readline().rstrip('\n')
    else:
        password=getpass.getpass('New Prime Agent Studio password: ')
        if password!=getpass.getpass('Repeat password: '):raise RuntimeError('Passwords do not match')
    if len(password)<6:raise RuntimeError('Use at least 6 characters for Prime Agent Studio password')
    old=p.read_bytes() if p.exists() else b''
    p.parent.mkdir(parents=True,exist_ok=True)
    if old:
        backups=p.parent/'password-backups';backups.mkdir(mode=0o700,exist_ok=True)
        backup=backups/('password-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.txt')
        fd=os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'wb') as f:f.write(old)
    tmp=p.with_name(p.name+'.new')
    fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:f.write(password.strip() + '\n')
    os.replace(tmp,p)
    print('Prime Agent Studio password saved privately.',flush=True)
    try:
        subprocess.run(['systemctl', 'restart', 'prime-agent-studio-proxy.service'], check=False, capture_output=True)
        print('Restarted prime-agent-studio-proxy.service.',flush=True)
    except Exception:
        pass

def set_tailscale_key(path,read_stdin=False):
    if os.geteuid()!=0:raise RuntimeError('Use sudo nixos-secrets tailscale-key')
    value=sys.stdin.readline().rstrip('\n') if read_stdin else getpass.getpass('Tailscale auth key (input hidden): ')
    if not value.startswith('tskey-auth-') or len(value)<30:
        raise RuntimeError('Supply a Tailscale enrollment auth key, not an OAuth client secret')
    p=Path(path);p.parent.mkdir(mode=0o700,parents=True,exist_ok=True);p.parent.chmod(0o700)
    if p.exists():
        backups=p.parent/'backups';backups.mkdir(mode=0o700,exist_ok=True)
        b=backups/('auth-'+datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')+'.key')
        fd=os.open(b,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,'wb') as f:f.write(p.read_bytes())
    tmp=p.with_name(p.name+'.new');fd=os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'w') as f:f.write(value+'\n')
    tmp.replace(p)
    print('Private enrollment key saved. The NixOS timer will enroll an unregistered node; an existing identity is left unchanged.')

if __name__=='__main__':
    os.umask(0o077)
    a=argparse.ArgumentParser()
    a.add_argument('--config',default='/home/nixos/.config/code-server/config.yaml')
    a.add_argument('--key-file',default='/var/lib/secrets/tailscale/auth.key')
    a.add_argument('--openscience-password-file',default='/home/nixos/.config/openscience/password')
    a.add_argument('--studio-password-file',default='/home/nixos/.config/prime-agent-studio/password')
    a.add_argument('--port',type=int,default=18080)
    s=a.add_subparsers(dest='command',required=True)
    s.add_parser('ensure-code')
    v=s.add_parser('code-password');v.add_argument('--set',action='store_true');v.add_argument('--stdin',action='store_true')
    s.add_parser('ensure-openscience')
    osp=s.add_parser('openscience-password');osp.add_argument('--set',action='store_true');osp.add_argument('--stdin',action='store_true')
    s.add_parser('ensure-studio')
    stp=s.add_parser('studio-password');stp.add_argument('--set',action='store_true');stp.add_argument('--stdin',action='store_true')
    k=s.add_parser('tailscale-key');k.add_argument('--stdin',action='store_true')
    args=a.parse_args()
    try:
        if args.command=='ensure-code':ensure_code_config(args.config,args.port)
        elif args.command=='code-password':
            if args.set or args.stdin:set_code_password(args.config,args.stdin)
            else:code_password(args.config)
        elif args.command=='ensure-openscience':ensure_openscience_password(args.openscience_password_file)
        elif args.command=='ensure-studio':ensure_studio_password(args.studio_password_file)
        elif args.command=='studio-password':
            if args.set or args.stdin:set_studio_password(args.studio_password_file,args.stdin)
            else:studio_password(args.studio_password_file)
        elif args.command=='openscience-password':
            if args.set or args.stdin:set_openscience_password(args.openscience_password_file,args.stdin)
            else:openscience_password(args.openscience_password_file)
        elif args.command=='tailscale-key':set_tailscale_key(args.key_file,args.stdin)
    except Exception as exc:print(str(exc),file=sys.stderr);sys.exit(1)
