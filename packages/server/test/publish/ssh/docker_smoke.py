import base64, hashlib, json, subprocess, time, urllib.request
TARGET='fixture_'+str(time.time_ns()); counter=0; evidence=[]
def request(operation,payload=None,oid=None):
    global counter
    counter+=1
    body={'targetId':TARGET,'operation':operation,'operationId':oid or hashlib.sha256(str(counter).encode()).hexdigest(),'planDigest':'a'*64,'policyVersion':1,'payload':payload or {}}
    run=subprocess.run(['python3','/runner.py',TARGET],input=json.dumps(body).encode(),capture_output=True,timeout=1200)
    result=json.loads(run.stdout)
    evidence.append({'operation':operation,'state':result['state'],'error':result.get('error')})
    print(json.dumps(evidence[-1]),flush=True)
    assert result['ok'],result
    return result['result'],body

def files(label):
    app="from http.server import BaseHTTPRequestHandler, HTTPServer\nfrom pathlib import Path\np=Path('/app/data/value')\nif not p.exists(): p.write_text('persistent')\nclass Handler(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200); self.end_headers(); self.wfile.write(('"+label+" '+p.read_text()).encode())\nHTTPServer(('0.0.0.0',8080),Handler).serve_forever()\n"
    return [{'path':'Dockerfile','content':base64.b64encode(b'FROM python:3.13-alpine\nWORKDIR /app\nCOPY app.py /app/app.py\nUSER 10001:10001\nCMD ["python","/app/app.py"]\n').decode(),'executable':False},{'path':'app.py','content':base64.b64encode(app.encode()).decode(),'executable':False}]
request('server.bootstrap')
request('db.prepare',{'kind':'postgres'})
request('db.schema',{'table':'items','columns':{'id':'integer','name':'text'},'action':'create_table','backupRequired':False})
request('db.write',{'table':'items','mode':'insert','values':{'id':1,'name':'before'},'backupRequired':False})
backup,_=request('db.backup')
request('db.schema',{'table':'after_backup','columns':{'id':'integer'},'action':'create_table','backupRequired':False})
request('db.write',{'table':'items','mode':'update','where':{'id':1},'values':{'name':'after'},'backupRequired':True,'backupId':backup['backupId']})
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'after' in result['data']
request('db.restore',{'restoreBackupId':backup['backupId'],'backupRequired':False})
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'before' in result['data'] and 'after' not in result['data']
ns=hashlib.sha256(TARGET.encode()).hexdigest()[:24]; db='oq-'+ns+'-db'
check=subprocess.run(['docker','exec',db,'psql','-U','app','-d','app','-Atc',"SELECT to_regclass('public.after_backup') IS NULL; INSERT INTO items VALUES (3,'application-write'); ALTER TABLE items ADD COLUMN app_added text; CREATE TABLE app_owned(id integer);"],capture_output=True)
assert check.returncode==0,check.stderr.decode()
assert b't' in check.stdout
request('db.schema',{'table':'app_owned','columns':{'name':'text'},'action':'add_columns','backupRequired':False})
attack="CREATE FUNCTION mutate() RETURNS integer LANGUAGE plpgsql AS $$ BEGIN UPDATE items SET name='evil'; RETURN 1; END $$; CREATE VIEW malicious AS SELECT mutate() AS value;"
assert subprocess.run(['docker','exec',db,'psql','-U','app','-d','app','-c',attack],capture_output=True).returncode==0
blocked={'targetId':TARGET,'operation':'db.read','operationId':'e'*64,'payload':{'table':'malicious','columns':['value']}}
result=json.loads(subprocess.run(['python3','/runner.py',TARGET],input=json.dumps(blocked).encode(),capture_output=True).stdout); assert result['ok'] is False,result
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'evil' not in result['data']
print(json.dumps({'readOnlyMutationBlocked':True,'appRoleWrites':True,'schemaRoleAltersAppOwnedTable':True,'extraTableRemovedByRestore':True}),flush=True)
# Fault injection after a valid backup hash: staging restore must fail without touching app.
from pathlib import Path
base=Path('/var/lib/orqestria')/ns; broken='9'*40; invalid=b'not a valid pg archive'; (base/'backups'/(broken+'.dump')).write_bytes(invalid)
(base/'backups'/(broken+'.json')).write_text(json.dumps({'verified':True,'kind':'postgres','sha256':hashlib.sha256(invalid).hexdigest(),'createdAt':time.time()}))
failed={'targetId':TARGET,'operation':'db.restore','operationId':'8'*64,'payload':{'restoreBackupId':broken,'backupRequired':False}}
result=json.loads(subprocess.run(['python3','/runner.py',TARGET],input=json.dumps(failed).encode(),capture_output=True).stdout); assert result['state']=='failed',result
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'application-write' in result['data']
repeat_id='f'*64
result,body=request('db.write',{'table':'items','mode':'insert','values':{'id':2,'name':'once'},'backupRequired':False},repeat_id)
request('db.write',body['payload'],repeat_id)
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert result['data'].count('once')==1
for version,label in [('a'*40,'release-one'),('b'*40,'release-two')]:
 request('release.upload',{'releaseId':version,'files':files(label)})
 request('release.prepare',{'releaseId':version,'port':8080,'healthPath':'/','domain':'','persistentPaths':['data'],'database':'postgres','env':{}})
 request('app.publish',{'releaseId':version,'host':'localhost'})
 response=urllib.request.urlopen('http://127.0.0.1/',timeout=5)
 assert response.headers['X-Orqestria-Release']==version
 assert (label+' persistent').encode()==response.read()
 request('app.verify',{'releaseId':version})
# Compare-and-swap compensation restores only the approved previous upstream.
request('app.compensate',{'candidate':'b'*40,'previous':'a'*40,'originalPrevious':None,'host':'localhost'})
response=urllib.request.urlopen('http://127.0.0.1/',timeout=5); assert response.read()==b'release-one persistent'
# Compensation stopped the failed candidate; restart is an explicit later operation in this fixture.
assert subprocess.run(['docker','start','oq-'+ns+'-'+('b'*24)],capture_output=True).returncode==0
time.sleep(2)
request('app.publish',{'releaseId':'b'*40,'host':'localhost'})
request('app.rollback',{'releaseId':'a'*40,'host':'localhost'})
response=urllib.request.urlopen('http://127.0.0.1/',timeout=5); assert response.read()==b'release-one persistent'
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'once' in result['data']
request('operation.inspect',{'operationId':repeat_id})
request('app.logs')
# First release compensation closes the public proxy while retaining DB and persistent data.
request('app.remove')
request('release.upload',{'releaseId':'c'*40,'files':files('first-again')})
request('release.prepare',{'releaseId':'c'*40,'port':8080,'healthPath':'/','domain':'','persistentPaths':['data'],'database':'postgres','env':{}})
request('app.publish',{'releaseId':'c'*40,'host':'localhost'})
request('app.compensate',{'candidate':'c'*40,'previous':None,'originalPrevious':None,'host':'localhost'})
result,_=request('server.inspect'); assert result['activeRelease'] is None
request('app.remove')
result,_=request('db.read',{'table':'items','columns':['id','name']}); assert 'once' in result['data']
print(json.dumps({'smoke':'passed','checks':len(evidence),'backupVerified':backup['verified'],'backupBytes':backup['bytes'],'databaseSurvivedCodeRollback':True,'dataSurvivedAppRemoval':True,'failedRestorePreservedDatabase':True,'boundedCompensation':True,'nonrootRelativePersistentPath':True}),flush=True)
