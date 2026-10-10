import importlib.util,json,unittest,tempfile,sys
from pathlib import Path
root=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location('reconcile',root/'scripts/tailscale-services.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
caps_status={'BackendState':'Running','Self':{'DNSName':'new-node.tail123.ts.net.'},'TailscaleIPs':['100.74.1.2']}
class FunnelTests(unittest.TestCase):
 def test_current_hostname_only(self):
  wanted=m.desired_config('new-node.tail123.ts.net.','http://127.0.0.1:18080',443)
  self.assertEqual(list(wanted['Web']),['new-node.tail123.ts.net:443']);self.assertTrue(wanted['AllowFunnel']['new-node.tail123.ts.net:443'])
 def test_multi_route(self):
  wanted=m.desired_config('new-node.tail123.ts.net.','http://127.0.0.1:18080',443,extra_routes=[('http://127.0.0.1:18090',8443)])
  self.assertEqual(sorted(wanted['Web'].keys()),['new-node.tail123.ts.net:443','new-node.tail123.ts.net:8443'])
  self.assertTrue(wanted['AllowFunnel']['new-node.tail123.ts.net:8443'])
  self.assertTrue(wanted['TCP']['8443']['HTTPS'])
 def test_three_routes(self):
  wanted=m.desired_config('new-node.tail123.ts.net.','http://127.0.0.1:18080',443,extra_routes=[('http://127.0.0.1:18091',8443),('http://127.0.0.1:18096',10000)])
  self.assertEqual(sorted(wanted['Web'].keys()),['new-node.tail123.ts.net:10000','new-node.tail123.ts.net:443','new-node.tail123.ts.net:8443'])
  self.assertTrue(wanted['AllowFunnel']['new-node.tail123.ts.net:10000'])
  self.assertTrue(wanted['TCP']['10000']['HTTPS'])
 def test_idempotent_no_reset(self):
  desired=m.desired_config(caps_status['Self']['DNSName'],'http://127.0.0.1:18080',443);calls=[]
  def fake(ts,args,timeout=30):
   calls.append(args)
   if args[0]=='status':return json.dumps(caps_status)
   return json.dumps(desired)
  old=m.run;m.run=fake
  try:m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertFalse(any(a[:2]==['serve','reset'] for a in calls));self.assertEqual(len(calls),2)
 def test_wrong_backend_and_old_hostname_restored(self):
  desired=m.desired_config(caps_status['Self']['DNSName'],'http://127.0.0.1:18080',443);calls=[];reads=0
  def fake(ts,args,timeout=30):
   nonlocal reads;calls.append(args)
   if args[0]=='status':return json.dumps(caps_status)
   if args[:2]==['funnel','status']:
    reads+=1;return json.dumps({'Web':{'old-host.tail.ts.net:443':{'Handlers':{'/':{'Proxy':'http://127.0.0.1:8080'}}}}} if reads==1 else desired)
   return ''
  old=m.run;m.run=fake
  try:m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertIn(['serve','reset'],calls);self.assertTrue(any(a[:3]==['funnel','--bg','--yes'] for a in calls))
 def test_unrelated_service_blocks_reset(self):
  calls=[]
  def fake(ts,args,timeout=30):
   calls.append(args);return json.dumps(caps_status if args[0]=='status' else {'Services':{'svc:other':{}}})
  old=m.run;m.run=fake
  try:
   with self.assertRaises(RuntimeError):m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertNotIn(['serve','reset'],calls)
 def test_missing_account_waits_without_change(self):
  old=m.run;calls=[]
  def fake(ts,args,timeout=30):calls.append(args);return json.dumps({'BackendState':'NeedsLogin'})
  m.run=fake
  try:m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertEqual(len(calls),1)
 def test_missing_https_name_fails(self):
  with self.assertRaises(RuntimeError):m.desired_config('','http://127.0.0.1:18080',443)
 def test_portable_tail_ipv4(self):self.assertEqual(m.tail_ip({'TailscaleIPs':['fd7a:115c::1','100.74.1.2']}),'100.74.1.2')
 def test_null_serve_config_restored(self):
  desired=m.desired_config(caps_status['Self']['DNSName'],'http://127.0.0.1:18080',443);calls=[];reads=0
  def fake(ts,args,timeout=30):
   nonlocal reads;calls.append(args)
   if args[0]=='status':return json.dumps(caps_status)
   if args[:2]==['funnel','status']:
    reads+=1;return 'null' if reads==1 else json.dumps(desired)
   return ''
  old=m.run;m.run=fake
  try:m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertIn(['serve','reset'],calls)
 def test_null_self_blocks_mutation(self):
  calls=[]
  def fake(ts,args,timeout=30):calls.append(args);return json.dumps({'BackendState':'Running','Self':None})
  old=m.run;m.run=fake
  try:
   with self.assertRaises(RuntimeError):m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertEqual(len(calls),1)
 def test_expired_node_blocks_mutation(self):
  calls=[];expired={**caps_status,'Self':{**caps_status['Self'],'Expired':True}}
  def fake(ts,args,timeout=30):calls.append(args);return json.dumps(expired)
  old=m.run;m.run=fake
  try:
   with self.assertRaises(RuntimeError):m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertEqual(len(calls),1)
 def test_rename_during_reconcile_fails_postcondition(self):
  old_desired=m.desired_config(caps_status['Self']['DNSName'],'http://127.0.0.1:18080',443);reads=0;status_reads=0
  def fake(ts,args,timeout=30):
   nonlocal reads,status_reads
   if args[0]=='status':
    status_reads+=1
    return json.dumps(caps_status if status_reads==1 else {**caps_status,'Self':{'DNSName':'renamed.tail123.ts.net.'}})
   if args[:2]==['funnel','status']:
    reads+=1;return json.dumps({} if reads==1 else old_desired)
   return ''
  old=m.run;m.run=fake
  try:
   with self.assertRaisesRegex(RuntimeError,'postcondition'):m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
 def test_offline_control_plane_keeps_valid_config(self):
  desired=m.desired_config(caps_status['Self']['DNSName'],'http://127.0.0.1:18080',443);calls=[]
  def fake(ts,args,timeout=30):
   calls.append(args);return json.dumps({**caps_status,'Self':{**caps_status['Self'],'Online':False}} if args[0]=='status' else desired)
  old=m.run;m.run=fake
  try:m.reconcile('fake','http://127.0.0.1:18080',443)
  finally:m.run=old
  self.assertFalse(any(a[:2]==['serve','reset'] for a in calls))
if __name__=='__main__':unittest.main()
