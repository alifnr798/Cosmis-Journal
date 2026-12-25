import json,sys,gzip,base64
sys.path.insert(0,'scripts')
import build_profiles as b
from update_db import Http
m=set(json.load(open('tmpcek/miss.json'))); db=json.load(open('docs/data/journals.json')); db['journals']=[j for j in db['journals'] if j['id'] in m]
c=b.fetch(db,Http(email=''))
s=base64.b64encode(gzip.compress(json.dumps(c,ensure_ascii=False).encode())).decode()
for i in range(0,len(s),4000): print('B64',s[i:i+4000],flush=True)
