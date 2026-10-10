import importlib.util,json,tempfile,hashlib,unittest
from pathlib import Path
root=Path(__file__).resolve().parent.parent
spec=importlib.util.spec_from_file_location('cred',root/'scripts/credentials.py');m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class CredentialTests(unittest.TestCase):
 def test_existing_yaml_never_rewritten(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'config.yaml';old=b'auth: password\npassword: TEST-ONLY-DO-NOT-USE\n';p.write_bytes(old);m.ensure_code_config(p,18080);self.assertEqual(old,p.read_bytes());self.assertEqual(p.stat().st_mode&0o777,0o600)
 def test_missing_config_private_random_yaml(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'sub/config.yaml';m.ensure_code_config(p,18080);doc=json.loads(p.read_text());self.assertEqual(doc['auth'],'password');self.assertGreaterEqual(len(doc['password']),40);self.assertEqual(p.stat().st_mode&0o777,0o600);self.assertEqual(doc['bind-addr'],'127.0.0.1:18080')
 def test_refuse_symlink(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'config.yaml';t=Path(d)/'private';t.write_text('private');p.symlink_to(t)
   with self.assertRaises(RuntimeError):m.ensure_code_config(p,18080)
 def test_openscience_password(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'password'
   m.ensure_openscience_password(p, 'mysecretpass')
   self.assertEqual(p.read_text().strip(), 'mysecretpass')
   self.assertEqual(p.stat().st_mode&0o777, 0o600)
 def test_studio_password(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/'password'
   m.ensure_studio_password(p, 'mystudiopass')
   self.assertEqual(p.read_text().strip(), 'mystudiopass')
   self.assertEqual(p.stat().st_mode&0o777, 0o600)
if __name__=='__main__':unittest.main()
