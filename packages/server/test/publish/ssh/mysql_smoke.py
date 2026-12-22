import hashlib,json,subprocess,time
TARGET='mysql_fixture_'+str(time.time_ns());counter=0
def req(op,payload=None,expect=True):
 global counter;counter+=1
 body={'targetId':TARGET,'operation':op,'operationId':hashlib.sha256(str(counter).encode()).hexdigest(),'planDigest':'a'*64,'policyVersion':1,'payload':payload or {}}
 result=json.loads(subprocess.run(['python3','/runner.py',TARGET],input=json.dumps(body).encode(),capture_output=True,timeout=1200).stdout)
 print(json.dumps({'operation':op,'state':result['state'],'error':result.get('error')}),flush=True)
 assert result['ok']==expect,result
 return result['result']
req('server.bootstrap');req('db.prepare',{'kind':'mysql'})
req('db.schema',{'table':'items','columns':{'id':'integer','name':'text'},'action':'create_table','backupRequired':False})
req('db.write',{'table':'items','mode':'insert','values':{'id':1,'name':'before'},'backupRequired':False})
backup=req('db.backup')
req('db.schema',{'table':'extra','columns':{'id':'integer'},'action':'create_table','backupRequired':False})
req('db.write',{'table':'items','mode':'update','where':{'id':1},'values':{'name':'after'},'backupRequired':True,'backupId':backup['backupId']})
req('db.restore',{'restoreBackupId':backup['backupId'],'backupRequired':False})
result=req('db.read',{'table':'items','columns':['id','name']});assert 'before' in result['data'] and 'after' not in result['data']
req('db.read',{'table':'extra','columns':['id']},False)
# Failed staging import must not touch the active database, even if the artifact's checksum is valid.
ns=hashlib.sha256(TARGET.encode()).hexdigest()[:24];base='/var/lib/orqestria/'+ns;bad='b'*40
source=b'CREATE TABLE partial(id integer); INVALID SQL;'
open(base+'/backups/'+bad+'.dump','wb').write(source)
open(base+'/backups/'+bad+'.json','w').write(json.dumps({'verified':True,'kind':'mysql','sha256':hashlib.sha256(source).hexdigest(),'mysqlPlainTables':True,'tables':['partial']}))
req('db.restore',{'restoreBackupId':bad,'backupRequired':False},False)
result=req('db.read',{'table':'items','columns':['id','name']});assert 'before' in result['data']
print(json.dumps({'mysqlSmoke':'passed','exactSnapshot':True,'failedRestorePreservedDatabase':True,'backupVerified':backup['verified']}),flush=True)
