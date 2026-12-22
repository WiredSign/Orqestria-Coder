#!/usr/bin/python3
"""Root-owned, target-bound runner. JSON in/out; no arbitrary host shell or filesystem paths.
Machine error codes are localized by the Orqestria client. Never return command stderr.
"""
import base64, contextlib, fcntl, hashlib, http.client, json, os, pathlib, re, shutil, socket, subprocess, sys, tempfile, time, urllib.request

VERSION = '2'
LIMIT = 100 * 1024 * 1024
TARGET = sys.argv[1] if len(sys.argv) == 2 else ''
if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', TARGET):
    sys.exit(2)
NS = hashlib.sha256(TARGET.encode()).hexdigest()[:24]
BASE = pathlib.Path('/var/lib/orqestria') / NS
NETWORK = 'oq-' + NS
PROXY = NETWORK + '-proxy'

class Refused(Exception):
    pass

class OutcomeUnknown(Exception):
    pass

def check(ok, code):
    if not ok: raise Refused(code)

def run(args, timeout=180, input=None, error='command_failed'):
    try:
        result = subprocess.run(args, input=input, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin', 'HOME':'/root', 'DEBIAN_FRONTEND':'noninteractive'})
    except subprocess.TimeoutExpired:
        raise OutcomeUnknown('command_timed_out')
    except OSError:
        raise Refused(error)
    check(result.returncode == 0, error)
    check(len(result.stdout) <= 1024 * 1024, 'output_limit')
    return result.stdout.decode('utf8', errors='replace').strip()

def available(args):
    try: run(args, timeout=15); return True
    except Refused: return False

def atomic(path, value, mode=0o600):
    data = value if isinstance(value, str) else json.dumps(value, sort_keys=True, separators=(',', ':'))
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        os.chmod(stream.name, mode); stream.write(data); stream.flush(); os.fsync(stream.fileno()); name = stream.name
    os.replace(name, path)

def load(path, fallback=None):
    try: return json.loads(path.read_text())
    except (FileNotFoundError, ValueError): return fallback

def ident(value):
    check(isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value), 'invalid_id'); return value

def release(value):
    check(isinstance(value, str) and re.fullmatch(r'[a-f0-9]{12,64}', value), 'invalid_release'); return value

def container(version): return NETWORK + '-' + release(version)[:24]
def docker_json(args): return json.loads(run(['docker', *args]))
def container_exists(name): return available(['docker', 'container', 'inspect', name])
def owned(name):
    data = docker_json(['container', 'inspect', name])[0]
    check(data.get('Config', {}).get('Labels', {}).get('org.orqestria.target') == TARGET, 'resource_not_owned')
    return data

def os_info():
    info = {}
    try:
        for line in pathlib.Path('/etc/os-release').read_text().splitlines():
            if '=' in line:
                k, v = line.split('=', 1); info[k] = v.strip('"')
    except OSError: pass
    distro, version = info.get('ID', ''), info.get('VERSION_ID', '')
    supported = (distro == 'debian' and version in ('12','13')) or (distro == 'ubuntu' and version in ('22.04','24.04','26.04','26.10'))
    return {'id':distro, 'version':version, 'supported':supported, 'codename':info.get('UBUNTU_CODENAME', info.get('VERSION_CODENAME', ''))}

def port_free(port):
    try:
        with socket.socket() as connection:
            connection.setsockopt(socket.SOL_SOCKET,socket.SO_REUSEADDR,1)
            connection.bind(('0.0.0.0', port))
        return True
    except OSError: return False

RUNTIME_ENV = (('php','PHP_VERSION'),('node','NODE_VERSION'),('python','PYTHON_VERSION'))
def environment():
    """Security facts only: pending security updates, the kernel and the runtimes the live app image declares."""
    def attempt(read, fallback):
        try: return read()
        except (Refused,OutcomeUnknown,OSError,ValueError,KeyError,IndexError,TypeError): return fallback
    def updates():
        found=[]
        for line in run(['apt-get','-s','-o','Debug::NoLocking=1','upgrade'],timeout=60).splitlines():
            match=re.match(r'Inst (\S+) (?:\[[^\]]*\] )?\((\S+) ([^)]*)\)',line)
            if match and '-security' in match.group(3): found.append({'name':match.group(1)[:100],'version':match.group(2)[:100]})
        return found[:200]
    def runtimes():
        current=load(BASE / 'active.json', {}).get('current')
        if not current or not container_exists(container(current)): return {}
        values=dict(item.split('=',1) for item in docker_json(['container','inspect',container(current)])[0].get('Config',{}).get('Env') or [] if '=' in item)
        return {name:values[key] for name,key in RUNTIME_ENV if re.fullmatch(r'\d+(?:\.\d+){0,2}[0-9A-Za-z.~+-]{0,30}',values.get(key,''))}
    return {'kernel':attempt(lambda: run(['uname','-r'],timeout=15)[:100],None),'rebootRequired':pathlib.Path('/var/run/reboot-required').exists(),
        'securityUpdates':attempt(updates,None),'runtimes':attempt(runtimes,{})}

def inspect():
    docker = available(['docker','info','--format','{{.ServerVersion}}'])
    ours = docker and container_exists(PROXY)
    if ours: owned(PROXY)
    active = load(BASE / 'active.json', {})
    info = os_info(); compose = docker and available(['docker','compose','version'])
    return {'authenticated':True, 'runnerVersion':VERSION, 'targetId':TARGET, 'os':{k:info[k] for k in ('id','version','supported')}, 'docker':docker,
        'compose':compose, 'freeBytes':shutil.disk_usage(BASE).free,
        'ports':{'http':ours or port_free(80),'https':ours or port_free(443)}, 'activeRelease':active.get('current'), 'previousRelease':active.get('previous'),
        'environment':environment(),'ready':docker and compose and info['supported'] and (BASE / 'prepared').exists(), 'database':({'kind':load(BASE / 'database.json',{}).get('kind'),'ready':(BASE / 'database-ready').exists(),'initializing':load(BASE / 'database.json',{}).get('initializing') is True} if (BASE / 'database.json').exists() else None)}

def docker_stats(name):
    """One fixed, bounded Docker read; the socket and container are never supplied by the caller."""
    check(re.fullmatch(re.escape(NETWORK) + r'-[a-f0-9]{24}',name),'resource_not_owned')
    class DockerConnection(http.client.HTTPConnection):
        def connect(self):
            self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
            self.sock.settimeout(self.timeout)
            self.sock.connect('/var/run/docker.sock')
    connection=DockerConnection('localhost',timeout=5)
    try:
        # Without one-shot=true Docker returns the previous CPU sample too, normally after ~1s.
        connection.request('GET','/containers/' + name + '/stats?stream=false')
        response=connection.getresponse(); check(response.status==200,'metrics_unavailable')
        raw=response.read(1024*1024+1); check(len(raw)<=1024*1024,'output_limit')
        return json.loads(raw)
    finally: connection.close()

def host_metrics():
    """Fixed Linux /proc reads only; unavailable capabilities are absent, never fabricated."""
    result={}
    def number(value):
        check(type(value) is int and 0<=value<=9007199254740991,'metrics_invalid'); return value
    try:
        with pathlib.Path('/proc/stat').open() as stream: line=stream.readline(4097)
        check(len(line)<=4096,'metrics_invalid')
        fields=line.split(); check(len(fields)>=5 and fields[0]=='cpu' and all(value.isdecimal() for value in fields[1:]),'metrics_invalid')
        # guest/guest_nice are already included in user/nice. Count only the first eight columns.
        ticks=[number(int(value)) for value in fields[1:9]]
        with pathlib.Path('/proc/sys/kernel/random/boot_id').open() as stream: boot=stream.read(65).strip()
        check(re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',boot),'metrics_invalid')
        total=number(sum(ticks)); idle=number(ticks[3]+(ticks[4] if len(ticks)>4 else 0));check(total>0 and idle<=total,'metrics_invalid')
        result.update({'bootId':boot,'cpuTotalTicks':total,'cpuIdleTicks':idle})
    except OSError: pass
    try:
        with pathlib.Path('/proc/meminfo').open() as stream: text=stream.read(32769)
        check(len(text)<=32768,'metrics_invalid')
        memory={}
        for line in text.splitlines():
            if line.startswith(('MemTotal:','MemAvailable:')):
                match=re.fullmatch(r'(MemTotal|MemAvailable):\s+(\d+)\s+kB',line)
                check(match is not None,'metrics_invalid');memory[match.group(1)]=number(int(match.group(2))*1024)
        # MemAvailable accounts for reclaimable cache. Do not substitute MemFree on older kernels.
        if 'MemTotal' in memory and 'MemAvailable' in memory:
            check(memory['MemTotal']>0 and memory['MemAvailable']<=memory['MemTotal'],'metrics_invalid')
            result.update({'memoryUsedBytes':memory['MemTotal']-memory['MemAvailable'],'memoryTotalBytes':memory['MemTotal']})
    except OSError: pass
    return result or None

def server_metrics():
    """Filesystem, available Linux host counters and active app container. No apt, scans, logs or DB calls."""
    def number(value):
        check(type(value) is int and 0<=value<=9007199254740991,'metrics_invalid'); return value
    def counter(value):
        check(type(value) is int and 0<=value<=18446744073709551615,'metrics_invalid'); return value
    fs=os.statvfs(BASE); size=number(fs.f_frsize); blocks=number(fs.f_blocks); free=number(fs.f_bfree); available=number(fs.f_bavail)
    check(size>0 and blocks>0 and available<=free<=blocks,'metrics_invalid')
    filesystem={'totalBytes':number(size*blocks),'usedBytes':number(size*(blocks-free)),'availableBytes':number(size*available)}
    if fs.f_files>0:
        check(0<=fs.f_ffree<=fs.f_files,'metrics_invalid')
        filesystem.update({'totalInodes':number(fs.f_files),'usedInodes':number(fs.f_files-fs.f_ffree)})
    result={'metricsVersion':1,'targetId':TARGET,'filesystem':filesystem}
    host=host_metrics()
    if host: result['host']=host
    active=load(BASE/'active.json',{}).get('current')
    if not active: return result
    name=container(active)
    # Unlike generic owned(), bound this frequent read to five seconds.
    data=json.loads(run(['docker','container','inspect',name],timeout=5))[0]
    check(data.get('Config',{}).get('Labels',{}).get('org.orqestria.target')==TARGET,'resource_not_owned')
    check(data.get('State',{}).get('Running') is True,'container_not_running')
    stats=docker_stats(name)
    try:
        cpu=stats['cpu_stats']; previous=stats['precpu_stats']; memory=stats['memory_stats']
        delta=counter(cpu['cpu_usage']['total_usage'])-counter(previous['cpu_usage']['total_usage'])
        system=counter(cpu['system_cpu_usage'])-counter(previous['system_cpu_usage'])
        online=number(cpu['online_cpus'])
        check(delta>=0 and system>0 and online>0,'metrics_invalid')
        config=data.get('HostConfig',{})
        # 100% describes the allocated CPU capacity, not a single host core.
        nano=number(config.get('NanoCpus',0)); quota=config.get('CpuQuota',0); period=config.get('CpuPeriod',0)
        capacity=nano/1_000_000_000 if nano else (quota/period if type(quota) is int and type(period) is int and quota>0 and period>0 else online)
        usage=number(memory['usage']); counters=memory.get('stats',{})
        cache=number(counters.get('total_inactive_file',counters.get('inactive_file',0)))
        limit=number(memory['limit']); check(limit>0 and 0<=cache<=usage,'metrics_invalid')
        result['container']={'cpuPercent':delta/system*online/capacity*100,'memoryUsedBytes':usage-cache,'memoryLimitBytes':limit}
    except (KeyError,TypeError,ValueError,ZeroDivisionError): raise Refused('metrics_invalid')
    return result

def install_docker_packages(info, engine):
    run(['apt-get','update'], timeout=300)
    run(['apt-get','install','-y','ca-certificates','curl','gnupg'], timeout=300)
    pathlib.Path('/etc/apt/keyrings').mkdir(exist_ok=True, mode=0o755)
    distro, codename = info['id'], info['codename']
    check(re.fullmatch(r'[a-z]+', codename), 'unsupported_os')
    run(['curl','--fail','--silent','--show-error','--location','https://download.docker.com/linux/' + distro + '/gpg','-o','/etc/apt/keyrings/orqestria-docker.asc'])
    os.chmod('/etc/apt/keyrings/orqestria-docker.asc',0o644)
    arch = run(['dpkg','--print-architecture'])
    check(re.fullmatch(r'[a-z0-9]+', arch), 'unsupported_architecture')
    atomic(pathlib.Path('/etc/apt/sources.list.d/orqestria-docker.sources'), 'Types: deb\nURIs: https://download.docker.com/linux/' + distro + '\nSuites: ' + codename + '\nComponents: stable\nArchitectures: ' + arch + '\nSigned-By: /etc/apt/keyrings/orqestria-docker.asc\n', 0o644)
    run(['apt-get','update'], timeout=300)
    packages=['docker-ce','docker-ce-cli','containerd.io','docker-buildx-plugin','docker-compose-plugin'] if engine else ['docker-compose-plugin']
    # Missing Compose must never remove or replace an existing Docker installation.
    run(['apt-get','install','-y','--no-remove',*packages], timeout=600)
    if engine: run(['systemctl','enable','--now','docker'])

def bootstrap(payload):
    info = os_info(); check(info['supported'], 'unsupported_os')
    check(shutil.disk_usage(BASE).free >= 2 * 1024**3, 'disk_space')
    docker = available(['docker','info','--format','{{.ServerVersion}}'])
    ours = docker and container_exists(PROXY)
    if ours: owned(PROXY)
    check(ours or (port_free(80) and port_free(443)), 'ports_occupied')
    compose = docker and available(['docker','compose','version'])
    if not docker or not compose:
        # Never replace an existing daemon/package or remove its data to make room.
        if not docker: check(not pathlib.Path('/usr/bin/docker').exists(), 'docker_needs_attention')
        install_docker_packages(info, engine=not docker)
    check(available(['docker','info','--format','{{.ServerVersion}}']) and available(['docker','compose','version']),'docker_needs_attention')
    if not available(['docker','network','inspect', NETWORK]): run(['docker','network','create','--label','org.orqestria.target=' + TARGET, NETWORK])
    network = docker_json(['network','inspect', NETWORK])[0]
    check(network.get('Labels',{}).get('org.orqestria.target') == TARGET, 'resource_not_owned')
    run(['docker','pull','caddy:2-alpine'], timeout=300)
    (BASE / 'proxy').mkdir(exist_ok=True, mode=0o700)
    (BASE / 'proxy-data').mkdir(exist_ok=True, mode=0o700)
    (BASE / 'proxy-config').mkdir(exist_ok=True, mode=0o700)
    atomic(BASE / 'prepared', VERSION)
    return inspect()

def upload(payload):
    version = release(payload.get('releaseId')); dest = BASE / 'releases' / version
    check(not dest.exists(), 'release_exists')
    files = payload.get('files'); check(isinstance(files,list) and 0 < len(files) <= 20000, 'invalid_source')
    parent = BASE / 'releases'; parent.mkdir(exist_ok=True, mode=0o700)
    stage = pathlib.Path(tempfile.mkdtemp(prefix='.upload-', dir=parent)); count = 0
    try:
        seen = set()
        for item in files:
            check(isinstance(item,dict), 'invalid_source')
            name = item.get('path'); check(isinstance(name,str) and '\\' not in name and '\x00' not in name and len(name) <= 1000, 'invalid_source_path')
            path = pathlib.PurePosixPath(name)
            check(not path.is_absolute() and str(path)==name and name not in seen and all(p not in ('..','.','') for p in path.parts), 'invalid_source_path')
            check(path.parts and '.git' not in path.parts and not any(part.startswith('.env') for part in path.parts), 'invalid_source_path')
            seen.add(name)
            content = base64.b64decode(item.get('content',''), validate=True); count += len(content)
            check(count <= 64 * 1024 * 1024, 'source_too_large')
            output = stage / path; output.parent.mkdir(parents=True,exist_ok=True,mode=0o755)
            with output.open('xb') as stream: stream.write(content)
            os.chmod(output,0o755 if item.get('executable') is True else 0o644)
        check((stage / 'Dockerfile').is_file(), 'dockerfile_missing')
        os.rename(stage, dest)
    finally:
        if stage.exists(): shutil.rmtree(stage)
    return {'releaseId':version,'uploaded':True,'files':len(files)}

def settings(payload):
    port = payload.get('port'); check(isinstance(port,int) and not isinstance(port,bool) and 1 <= port <= 65535, 'invalid_port')
    domain = payload.get('domain',''); check(isinstance(domain,str) and (domain == '' or re.fullmatch(r'(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?',domain)), 'invalid_domain')
    health = payload.get('healthPath','/'); check(isinstance(health,str) and health.startswith('/') and not health.startswith('//') and len(health)<=500 and not re.search(r'[\x00-\x20\\]',health), 'invalid_health_path')
    return {'port':port,'domain':domain,'healthPath':health}

def health(version, config):
    data = owned(container(version)); check(data.get('State',{}).get('Running') is True, 'container_not_running')
    address = data.get('NetworkSettings',{}).get('Networks',{}).get(NETWORK,{}).get('IPAddress','')
    check(re.fullmatch(r'[0-9.]+',address), 'network_missing')
    # http.client does not follow redirects, so a health check cannot target an unrelated URL.
    connection = http.client.HTTPConnection(address, config['port'], timeout=3)
    try:
        connection.request('GET',config['healthPath']); response=connection.getresponse(); response.read(4096)
        return 200 <= response.status < 400
    except (OSError,http.client.HTTPException): return False
    finally: connection.close()

def prepare(payload):
    version = release(payload.get('releaseId')); dest = BASE / 'releases' / version
    check((dest / 'Dockerfile').is_file(), 'dockerfile_missing')
    check((BASE / 'prepared').exists(), 'server_not_ready')
    config = settings(payload)
    env = payload.get('env',{});
    if payload.get('database') in ('postgres','mysql'): env={**env,**database_env(payload['database'])}
    check(isinstance(env,dict) and len(env)<=300, 'invalid_environment')
    lines=[]
    for key,value in env.items():
        check(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*',key) and isinstance(value,str) and '\n' not in value and '\r' not in value and '\x00' not in value and len(value)<=65536, 'invalid_environment')
        lines.append(key + '=' + value)
    envpath = BASE / ('env-' + version); atomic(envpath,'\n'.join(lines))
    name = container(version); check(not container_exists(name), 'release_exists')
    image = NETWORK + ':' + version
    run(['docker','build','--quiet','--label','org.orqestria.target=' + TARGET,'--tag',image,str(dest)], timeout=900, error='build_failed')
    args=['docker','run','--detach','--name',name,'--label','org.orqestria.target=' + TARGET,'--restart','unless-stopped','--network',NETWORK,'--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','256','--memory','1g','--cpus','2','--env-file',str(envpath)]
    paths=payload.get('persistentPaths',[]); check(isinstance(paths,list) and len(paths)<=20,'invalid_mount')
    workdir=docker_json(['image','inspect',image])[0].get('Config',{}).get('WorkingDir') or '/'
    for path in paths:
        check(isinstance(path,str) and re.fullmatch(r'[A-Za-z0-9_./-]+',path) and '..' not in pathlib.PurePosixPath(path).parts, 'invalid_mount')
        destination=pathlib.PurePosixPath(path if path.startswith('/') else workdir + '/' + path)
        check(destination.is_absolute() and str(destination)!='/' and not any(str(destination)==prefix or str(destination).startswith(prefix+'/') for prefix in ('/proc','/sys','/dev','/run','/var/run')), 'invalid_mount')
        mount=BASE / 'data' / hashlib.sha256(path.encode()).hexdigest()[:24]
        if not mount.exists():
            mount.mkdir(parents=True,mode=0o700)
            # The root-only parent isolates targets. The container's non-root application user
            # must be able to initialize its own persistent directory without host privileges.
            os.chmod(mount,0o1777)
        args += ['--mount','type=bind,src=' + str(mount) + ',dst=' + str(destination)]
    args.append(image)
    try:
        run(args, error='container_start_failed')
        if payload.get('deferHealth') is True:
            check(owned(name).get('State',{}).get('Running') is True,'container_not_running'); atomic(BASE / ('release-' + version + '.json'),config); return {'releaseId':version,'healthy':False,'awaitingMigration':True}
        ok=False
        for _ in range(40):
            if health(version,config): ok=True; break
            time.sleep(3)
        if not ok:
            run(['docker','stop',name]); raise Refused('health_check_failed')
        atomic(BASE / ('release-' + version + '.json'), config)
        return {'releaseId':version,'healthy':True}
    finally:
        envpath.unlink(missing_ok=True)

def switch(version, public_host):
    config=load(BASE / ('release-' + version + '.json')); check(isinstance(config,dict), 'release_missing')
    check(health(version,config),'health_check_failed')
    site=config['domain'] or ':80'
    text=site + ' {\n reverse_proxy ' + container(version) + ':' + str(config['port']) + '\n header X-Orqestria-Release ' + version + '\n}\n'
    path=BASE / 'proxy' / 'Caddyfile'; old=path.read_text() if path.exists() else None
    atomic(path,text,0o644)
    try:
        if container_exists(PROXY):
            owned(PROXY); run(['docker','exec',PROXY,'caddy','reload','--config','/etc/caddy/Caddyfile','--adapter','caddyfile'])
        else:
            check(port_free(80) and port_free(443),'ports_occupied')
            run(['docker','run','--detach','--name',PROXY,'--label','org.orqestria.target=' + TARGET,'--restart','unless-stopped','--network',NETWORK,'--publish','80:80','--publish','443:443','--publish','443:443/udp','--mount','type=bind,src=' + str(BASE / 'proxy') + ',dst=/etc/caddy,readonly','--mount','type=bind,src=' + str(BASE / 'proxy-data') + ',dst=/data','--mount','type=bind,src=' + str(BASE / 'proxy-config') + ',dst=/config','caddy:2-alpine'])
        # Ask Caddy's active config, not only its command exit status.
        active=None
        for _ in range(10):
            try: active=json.loads(run(['docker','exec',PROXY,'wget','-qO-','http://127.0.0.1:2019/config/'])); break
            except (Refused,ValueError): time.sleep(1)
        check(active is not None,'proxy_not_ready')
        check(container(version) + ':' + str(config['port']) in json.dumps(active),'proxy_not_switched')
    except OutcomeUnknown:
        raise
    except Exception:
        if old is not None:
            atomic(path,old,0o644)
            if container_exists(PROXY):
                try: run(['docker','exec',PROXY,'caddy','reload','--config','/etc/caddy/Caddyfile','--adapter','caddyfile'])
                except Refused: pass
        raise
    previous=load(BASE / 'active.json',{}).get('current')
    atomic(BASE / 'active.json',{'current':version,'previous':previous if previous != version else load(BASE / 'active.json',{}).get('previous')})
    return {'releaseId':version,'url':('https://' + config['domain']) if config['domain'] else ('http://' + public_host),'healthy':True,'httpsRequested':bool(config['domain'])}

def db_config():
    config=load(BASE / 'database.json'); check(isinstance(config,dict) and config.get('kind') in ('postgres','mysql'),'database_missing'); return config

def db_name(): return NETWORK + '-db'

def sql_name(name):
    check(isinstance(name,str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}',name),'invalid_database_identifier')
    return ('"' + name + '"') if db_config()['kind']=='postgres' else ('`' + name + '`')

def sql_value(value):
    if value is None: return 'NULL'
    if isinstance(value,bool): return 'TRUE' if value else 'FALSE'
    if isinstance(value,(int,float)):
        check(str(value) not in ('nan','inf','-inf'),'invalid_database_value'); return str(value)
    check(isinstance(value,str) and '\x00' not in value and len(value)<=65536,'invalid_database_value')
    if db_config()['kind']=='mysql': return 'CONVERT(0x' + value.encode().hex() + ' USING utf8mb4)' if value else "''"
    return "E'" + value.replace('\\','\\\\').replace("'","\\'") + "'"

def db_command(dump=False, role=None, database='app'):
    config=db_config(); name=db_name(); owned(name)
    if config['kind']=='postgres': return ['docker','exec','-i',name,'pg_dump','-U','postgres','-d','app','-Fc'] if dump else ['docker','exec','-i',name,'psql','-X','-q','-v','ON_ERROR_STOP=1','-U',role or 'postgres','-d',database,'-At']
    return ['docker','exec','-i',name,'mysqldump','--defaults-extra-file=/run/orqestria-db.cnf','--single-transaction','--routines','--triggers','app'] if dump else ['docker','exec','-i',name,'mysql','--defaults-extra-file=/run/orqestria-db.cnf',*(['--user=' + role,'--skip-password'] if role else []),'--batch','--raw','--skip-column-names',database]

def db_sql(sql,role=None,database='app'): return run(db_command(role=role,database=database),input=sql.encode(),timeout=120)

def db_prepare(payload):
    kind=payload.get('kind'); check(kind in ('postgres','mysql'),'database_kind_unsupported')
    config=load(BASE / 'database.json')
    if config and (BASE / 'database-ready').exists():
        check(config.get('kind')==kind,'database_kind_changed'); owned(db_name()); check(db_sql('SELECT 1;').strip().endswith('1'),'database_not_ready'); return {'kind':kind,'ready':True,'existing':True}
    if config:
        # A never-ready target has issued no application credentials. Resume using the same secrets
        # and preserve all on-disk database state; never reset an interrupted database directory.
        check(config.get('kind')==kind and config.get('initializing') is True,'database_needs_attention')
    else:
        import secrets
        config={'kind':kind,'password':secrets.token_urlsafe(36),'appPassword':secrets.token_urlsafe(36),'initializing':True}
        atomic(BASE / 'database.json',config)
    secret=config['password']; app_secret=config['appPassword']
    folder=BASE / 'database'; folder.mkdir(exist_ok=True,mode=0o700)
    args=['docker','run','--detach','--name',db_name(),'--label','org.orqestria.target=' + TARGET,'--restart','unless-stopped','--network',NETWORK]
    envpath=BASE / 'database.env'
    if kind=='postgres':
        atomic(envpath,'POSTGRES_PASSWORD=' + secret + '\nPOSTGRES_DB=app\n')
        args += ['--env-file',str(envpath),'--mount','type=bind,src=' + str(folder) + ',dst=/var/lib/postgresql/data','postgres:17-alpine']
    else:
        atomic(envpath,'MYSQL_ROOT_PASSWORD=' + secret + '\nMYSQL_DATABASE=app\n')
        atomic(BASE / 'mysql-client.cnf','[client]\nuser=root\npassword=' + secret + '\n')
        args += ['--env-file',str(envpath),'--mount','type=bind,src=' + str(folder) + ',dst=/var/lib/mysql','--mount','type=bind,src=' + str(BASE / 'mysql-client.cnf') + ',dst=/run/orqestria-db.cnf,readonly','mysql:8.4']
    try:
        if container_exists(db_name()):
            data=owned(db_name())
            if data.get('State',{}).get('Running') is not True: run(['docker','start',db_name()])
        else: run(args,timeout=300)
        for _ in range(60):
            try:
                if db_sql('SELECT 1;').strip().endswith('1'): break
            except Refused: pass
            time.sleep(2)
        else: raise Refused('database_not_ready')
        if kind=='postgres':
            for role in ('app','oq_read','oq_write','oq_delete','oq_schema'):
                db_sql('DO $$ BEGIN CREATE ROLE ' + role + ' LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;')
            db_sql('ALTER ROLE app PASSWORD ' + sql_value(app_secret) + '; GRANT app TO oq_schema; GRANT CONNECT ON DATABASE app TO app,oq_read,oq_write,oq_delete,oq_schema; ALTER SCHEMA public OWNER TO oq_schema; GRANT USAGE ON SCHEMA public TO app,oq_read,oq_write,oq_delete; GRANT CREATE ON SCHEMA public TO app; ALTER ROLE oq_read SET default_transaction_read_only=on; ALTER ROLE oq_read SET statement_timeout=30000;')
            for owner in ('app','oq_schema'):
                db_sql('ALTER DEFAULT PRIVILEGES FOR ROLE ' + owner + ' IN SCHEMA public GRANT SELECT ON TABLES TO oq_read; ALTER DEFAULT PRIVILEGES FOR ROLE ' + owner + ' IN SCHEMA public GRANT SELECT,INSERT,UPDATE ON TABLES TO oq_write; ALTER DEFAULT PRIVILEGES FOR ROLE ' + owner + ' IN SCHEMA public GRANT SELECT,DELETE ON TABLES TO oq_delete; ALTER DEFAULT PRIVILEGES FOR ROLE ' + owner + ' IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO app; ALTER DEFAULT PRIVILEGES FOR ROLE ' + owner + ' IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO app,oq_write;')
        else:
            db_sql('CREATE USER IF NOT EXISTS app@\'%\' IDENTIFIED BY \'' + app_secret + '\'; GRANT ALL PRIVILEGES ON app.* TO app@\'%\';')
            for role,privileges in (('oq_read','SELECT'),('oq_write','SELECT,INSERT,UPDATE'),('oq_delete','SELECT,DELETE'),('oq_schema','CREATE,ALTER,INDEX,REFERENCES')):
                db_sql('CREATE USER IF NOT EXISTS ' + role + '@localhost; GRANT ' + privileges + ' ON app.* TO ' + role + '@localhost;')
        atomic(BASE / 'database-ready',kind); atomic(BASE / 'database.json',{**config,'initializing':False})
        return {'kind':kind,'ready':True,'existing':False}
    finally: envpath.unlink(missing_ok=True)

def database_env(kind):
    config=db_config(); check(config['kind']==kind and (BASE / 'database-ready').exists(),'database_not_ready')
    from urllib.parse import quote
    port='5432' if kind=='postgres' else '3306'
    return {'DATABASE_URL':kind + '://app:' + quote(config['appPassword'],safe='') + '@' + db_name() + ':' + port + '/app',
        'DB_CONNECTION':'pgsql' if kind=='postgres' else 'mysql','DB_HOST':db_name(),'DB_PORT':port,'DB_DATABASE':'app','DB_USERNAME':'app','DB_PASSWORD':config['appPassword']}

def db_backup(payload):
    import secrets
    backup=secrets.token_hex(20); folder=BASE / 'backups'; folder.mkdir(exist_ok=True,mode=0o700)
    path=folder / (backup + '.dump')
    with path.open('xb') as output:
        os.chmod(path,0o600)
        try: result=subprocess.run(db_command(dump=True),stdout=output,stderr=subprocess.DEVNULL,timeout=600)
        except subprocess.TimeoutExpired: raise OutcomeUnknown('backup_timed_out')
        except OSError: raise Refused('backup_failed')
        check(result.returncode==0,'backup_failed'); output.flush(); os.fsync(output.fileno())
    check(path.stat().st_size>0,'backup_empty')
    if db_config()['kind']=='postgres':
        # Inspect the archive through the database's pg_restore without copying it into a container.
        with path.open('rb') as source:
            result=subprocess.run(['docker','exec','-i',db_name(),'pg_restore','--list'],stdin=source,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=60)
        check(result.returncode==0,'backup_invalid')
    digest=file_digest(path)
    metadata={'backupId':backup,'sha256':digest,'bytes':path.stat().st_size,'createdAt':time.time(),'kind':db_config()['kind'],'verified':True}
    if db_config()['kind']=='mysql': metadata.update({'mysqlPlainTables':mysql_plain_tables(),'tables':mysql_tables()})
    atomic(folder / (backup + '.json'),metadata); return metadata

def file_digest(path):
    digest=hashlib.sha256()
    with path.open('rb') as source:
        while True:
            block=source.read(1024*1024)
            if not block: break
            digest.update(block)
    return digest.hexdigest()

def checked_backup(backup):
    check(isinstance(backup,str) and re.fullmatch(r'[a-f0-9]{40}',backup),'backup_required')
    path=BASE / 'backups' / (backup + '.dump'); metadata=load(BASE / 'backups' / (backup + '.json'))
    check(isinstance(metadata,dict) and metadata.get('verified') is True and metadata.get('kind')==db_config()['kind'] and path.is_file(),'backup_invalid')
    check(file_digest(path)==metadata['sha256'],'backup_invalid'); return path

def backup_guard(payload):
    if payload.get('backupRequired',True):
        checked_backup(payload.get('backupId')); metadata=load(BASE / 'backups' / (payload['backupId'] + '.json')); check(time.time()-metadata['createdAt']<3600,'backup_expired')

def db_restore(payload):
    backup_guard(payload); path=checked_backup(payload.get('restoreBackupId')); config=db_config()
    import secrets
    suffix=secrets.token_hex(8); stage='oq_restore_' + suffix; previous='oq_previous_' + suffix
    metadata=load(path.with_suffix('.json'))
    if config['kind']=='postgres':
        db_sql('CREATE DATABASE ' + stage + ' TEMPLATE template0;',database='postgres')
        with path.open('rb') as source:
            result=subprocess.run(['docker','exec','-i',db_name(),'pg_restore','--single-transaction','--exit-on-error','-U','postgres','-d',stage],stdin=source,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=600)
        check(result.returncode==0,'restore_failed')
        check(db_sql('SELECT 1;',database=stage).strip()=='1','restore_verify_failed')
        # Only a fully restored database may replace app. The names change in one transaction;
        # existing connections are closed after new connections have been fenced out.
        try:
            db_sql("ALTER DATABASE app ALLOW_CONNECTIONS false; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='app';",database='postgres')
            db_sql('BEGIN; ALTER DATABASE app RENAME TO ' + previous + '; ALTER DATABASE ' + stage + ' RENAME TO app; ALTER DATABASE app ALLOW_CONNECTIONS true; COMMIT;',database='postgres')
        except Refused:
            # A known SQL error rolled back the rename transaction; restore access to the old database.
            db_sql('ALTER DATABASE app ALLOW_CONNECTIONS true;',database='postgres'); raise
    else:
        # MySQL has no atomic database rename. InnoDB base tables can be exchanged atomically;
        # views, triggers and stored programs need a reviewed database-specific restoration.
        check(metadata.get('mysqlPlainTables') is True and mysql_plain_tables(),'restore_schema_unsupported')
        expected=metadata.get('tables'); check(isinstance(expected,list) and all(re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,62}',name) for name in expected),'restore_schema_unsupported')
        current=mysql_tables(); db_sql('CREATE DATABASE ' + stage + '; CREATE DATABASE ' + previous + ';')
        with path.open('rb') as source:
            result=subprocess.run(db_command(database=stage),stdin=source,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=600)
        check(result.returncode==0,'restore_failed')
        check(sorted(mysql_tables(stage))==sorted(expected) and mysql_plain_tables(stage),'restore_verify_failed')
        pairs=[sql_name('app') + '.' + sql_name(name) + ' TO ' + sql_name(previous) + '.' + sql_name(name) for name in current]
        pairs += [sql_name(stage) + '.' + sql_name(name) + ' TO ' + sql_name('app') + '.' + sql_name(name) for name in expected]
        if pairs: db_sql('SET lock_wait_timeout=30; SET FOREIGN_KEY_CHECKS=0; RENAME TABLE ' + ','.join(pairs) + '; SET FOREIGN_KEY_CHECKS=1;')
    check(db_sql('SELECT 1;').strip()=='1','restore_verify_failed')
    return {'restored':True,'backupId':payload['restoreBackupId'],'previousDatabasePreserved':True}

def mysql_tables(database='app'):
    return db_sql('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=' + sql_value(database) + " AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME;").splitlines()

def mysql_plain_tables(database='app'):
    value=sql_value(database)
    count=db_sql("SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=" + value + " AND (TABLE_TYPE<>'BASE TABLE' OR ENGINE<>'InnoDB')) + (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=" + value + ') + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=' + value + ') + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=' + value + ');')
    return count.strip()=='0'

def db_data(operation,payload):
    table=sql_name(payload.get('table')); where=payload.get('where',{})
    check(isinstance(where,dict) and len(where)<=20,'invalid_database_filter')
    condition=' AND '.join(sql_name(k) + (' IS NULL' if v is None else '=' + sql_value(v)) for k,v in where.items())
    if operation=='db.read':
        columns=payload.get('columns'); check(isinstance(columns,list) and 0<len(columns)<=30,'invalid_database_columns')
        limit=payload.get('limit',50); check(isinstance(limit,int) and 1<=limit<=100,'invalid_database_limit')
        max_characters=max(32,min(4096,500000//(len(columns)*limit*4)))
        cast='TEXT' if db_config()['kind']=='postgres' else 'CHAR'
        sql='SELECT ' + ','.join('LEFT(CAST(' + sql_name(c) + ' AS ' + cast + '),' + str(max_characters) + ')' for c in columns) + ' FROM ' + table + (' WHERE ' + condition if condition else '') + ' LIMIT ' + str(limit)
        start='BEGIN READ ONLY;' if db_config()['kind']=='postgres' else 'START TRANSACTION READ ONLY;'
        return {'data':db_sql(start + sql + '; COMMIT;',role='oq_read'),'maxCharactersPerValue':max_characters}
    backup_guard(payload)
    if operation=='db.write':
        values=payload.get('values'); check(isinstance(values,dict) and 0<len(values)<=30,'invalid_database_values')
        if payload.get('mode')=='insert': sql='INSERT INTO ' + table + ' (' + ','.join(sql_name(k) for k in values) + ') VALUES (' + ','.join(sql_value(v) for v in values.values()) + ')'
        else:
            check(payload.get('mode')=='update' and condition,'database_filter_required')
            sql='UPDATE ' + table + ' SET ' + ','.join(sql_name(k) + '=' + sql_value(v) for k,v in values.items()) + ' WHERE ' + condition
    else:
        check(condition,'database_filter_required'); sql='DELETE FROM ' + table + ' WHERE ' + condition
    db_sql('BEGIN; ' + sql + '; COMMIT;',role='oq_write' if operation=='db.write' else 'oq_delete'); return {'applied':True}

def db_schema(payload):
    backup_guard(payload)
    table=sql_name(payload.get('table')); columns=payload.get('columns'); check(isinstance(columns,dict) and 0<len(columns)<=30,'invalid_database_columns')
    allowed={'text':'TEXT','integer':'INTEGER','bigint':'BIGINT','boolean':'BOOLEAN','timestamp':'TIMESTAMP'}
    definitions=[]
    for column,kind in columns.items(): check(kind in allowed,'invalid_database_type'); definitions.append(sql_name(column) + ' ' + allowed[kind])
    action=payload.get('action'); check(action in ('create_table','add_columns'),'schema_action_unsupported')
    sql='CREATE TABLE ' + table + ' (' + ','.join(definitions) + ')' if action=='create_table' else 'ALTER TABLE ' + table + ' ' + ','.join('ADD COLUMN ' + value for value in definitions)
    if action=='create_table' and db_config()['kind']=='postgres': sql += '; ALTER TABLE ' + table + ' OWNER TO app'
    db_sql(sql + ';',role='oq_schema'); return {'applied':True}

def db_migrate(payload):
    check(payload.get('class')=='backward_compatible','migration_maintenance_required')
    backup_guard(payload); version=release(payload.get('releaseId')); name=container(version); owned(name)
    command=payload.get('command'); check(isinstance(command,list) and 0<len(command)<=40 and all(isinstance(v,str) and '\x00' not in v and len(v)<=4000 for v in command),'invalid_migration')
    run(['docker','exec',name,*command],timeout=600)
    config=load(BASE / ('release-' + version + '.json')); check(isinstance(config,dict),'release_missing')
    check(health(version,config),'health_check_failed')
    return {'migrated':True,'releaseId':version}

def files_delete(payload):
    paths=payload.get('paths'); check(isinstance(paths,list) and 0<len(paths)<=100,'invalid_files')
    data=BASE / 'data'; removed=[]
    for value in paths:
        check(isinstance(value,str) and not value.startswith('/') and '\\' not in value,'invalid_file_path')
        parts=value.split('/'); check(all(part not in ('','.','..') for part in parts),'invalid_file_path')
        # Open every component without following links; an app can change its uploaded files concurrently.
        descriptor=os.open(data,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in parts[:-1]:
                child=os.open(part,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,dir_fd=descriptor); os.close(descriptor); descriptor=child
            import stat
            info=os.stat(parts[-1],dir_fd=descriptor,follow_symlinks=False); check(stat.S_ISREG(info.st_mode),'invalid_file_path')
            os.unlink(parts[-1],dir_fd=descriptor); removed.append(value)
        finally: os.close(descriptor)
    return {'removed':removed}

def perform(operation,payload):
    if operation=='server.inspect': return inspect()
    if operation=='server.metrics': return server_metrics()
    if operation=='server.bootstrap': return bootstrap(payload)
    if operation=='db.prepare': return db_prepare(payload)
    if operation=='db.backup': return db_backup(payload)
    if operation=='db.restore': return db_restore(payload)
    if operation in ('db.read','db.write','db.delete'): return db_data(operation,payload)
    if operation=='db.schema': return db_schema(payload)
    if operation=='db.migrate': return db_migrate(payload)
    if operation=='files.delete': return files_delete(payload)
    if operation=='db.drop':
        backup_guard(payload); owned(db_name()); run(['docker','rm','--force',db_name()]); shutil.rmtree(BASE / 'database'); (BASE / 'database.json').unlink(); (BASE / 'database-ready').unlink(missing_ok=True); return {'dropped':True}
    if operation=='volume.delete':
        slot=payload.get('volume'); check(isinstance(slot,str) and re.fullmatch(r'[a-f0-9]{24}',slot),'invalid_volume')
        check(not load(BASE / 'active.json',{}).get('current'),'application_must_be_removed'); folder=BASE / 'data' / slot
        check(folder.is_dir() and not folder.is_symlink(),'invalid_volume'); shutil.rmtree(folder); return {'removed':slot}
    if operation=='app.remove':
        for candidate in ((BASE / 'releases').iterdir() if (BASE / 'releases').exists() else []):
            if re.fullmatch(r'[a-f0-9]{12,64}',candidate.name) and container_exists(container(candidate.name)):
                owned(container(candidate.name)); run(['docker','rm','--force',container(candidate.name)])
        if container_exists(PROXY): owned(PROXY); run(['docker','rm','--force',PROXY])
        atomic(BASE / 'active.json',{}); return {'removed':True,'dataPreserved':True}
    if operation=='release.upload': return upload(payload)
    if operation=='release.prepare': return prepare(payload)
    if operation=='app.compensate':
        candidate=release(payload.get('candidate')); previous=payload.get('previous'); prior=payload.get('originalPrevious'); active=load(BASE / 'active.json',{})
        check(prior is None or re.fullmatch(r'[a-f0-9]{12,64}',str(prior)),'invalid_release')
        check(active.get('current')==candidate and active.get('previous')==previous,'compensation_state_changed')
        if previous is None:
            if container_exists(PROXY): owned(PROXY); run(['docker','rm','--force',PROXY])
            if container_exists(container(candidate)): owned(container(candidate)); run(['docker','stop',container(candidate)])
            atomic(BASE / 'active.json',{}); return {'releaseId':None,'url':None,'compensated':True}
        previous=release(previous); result=switch(previous,payload.get('host','')); prior=payload.get('originalPrevious')
        check(prior is None or re.fullmatch(r'[a-f0-9]{12,64}',str(prior)),'invalid_release')
        atomic(BASE / 'active.json',{'current':previous,'previous':prior})
        if candidate!=previous and container_exists(container(candidate)): owned(container(candidate)); run(['docker','stop',container(candidate)])
        return {**result,'compensated':True}
    if operation in ('app.publish','app.rollback'):
        version=release(payload.get('releaseId')); host=payload.get('host','')
        check(isinstance(host,str) and re.fullmatch(r'[A-Za-z0-9.:[\]-]+',host),'invalid_host')
        return switch(version,host)
    if operation=='app.verify':
        version=release(payload.get('releaseId')); config=load(BASE / ('release-' + version + '.json'))
        check(isinstance(config,dict),'release_missing')
        check(load(BASE / 'active.json',{}).get('current')==version,'version_mismatch')
        check(health(version,config),'health_check_failed')
        return {'releaseId':version,'healthy':True,'healthPath':config['healthPath']}
    if operation=='app.logs':
        version=release(load(BASE / 'active.json',{}).get('current')); name=container(version); data=owned(name)
        lines=run(['docker','logs','--tail','100',name])
        for entry in data.get('Config',{}).get('Env',[]):
            secret=entry.split('=',1)[1] if '=' in entry else ''
            if len(secret)>=4: lines=lines.replace(secret,'[redacted]')
        lines=re.sub(r'(?i)(password|secret|token|authorization|api[_-]?key)([=: ]+)[^\s,;]+',r'\1\2[redacted]',lines)
        lines=re.sub(r'://[^/@\s]+:[^/@\s]+@','://[redacted]@',lines)
        return {'lines':lines.splitlines()[-100:]}
    if operation=='app.restart':
        version=release(load(BASE / 'active.json',{}).get('current')); name=container(version); owned(name); run(['docker','restart',name]); return {'releaseId':version}
    if operation=='release.cleanup':
        protected=load(BASE / 'active.json',{}); removed=[]
        versions=payload.get('releaseIds'); check(isinstance(versions,list) and 0<len(versions)<=100,'invalid_releases')
        for version in versions: release(version); check(version not in protected.values(),'release_protected')
        for version in versions:
            name=container(version)
            if container_exists(name): owned(name); run(['docker','rm','--force',name])
            folder=BASE / 'releases' / version
            if folder.exists(): shutil.rmtree(folder)
            removed.append(version)
        return {'removed':removed}
    # Unsupported data operations stay denied; this is not an arbitrary SQL/shell endpoint.
    raise Refused('operation_not_supported')

def response(operation_id,state,result=None,error=None):
    item={'ok':state=='succeeded','operationId':operation_id,'state':state,'result':result or {}}
    if error: item['error']=error
    return item

def process_start(pid):
    return pathlib.Path('/proc/' + str(pid) + '/stat').read_text().split()[21]

def main():
    check(os.geteuid()==0,'runner_not_root')
    raw=sys.stdin.buffer.read(LIMIT+1); check(len(raw)<=LIMIT,'request_too_large')
    request=json.loads(raw); check(isinstance(request,dict) and request.get('targetId')==TARGET,'target_mismatch')
    operation=request.get('operation'); operation_id=ident(request.get('operationId'))
    payload=request.get('payload',{}); check(isinstance(payload,dict),'invalid_payload')
    # Metrics must not create a receipt, lock, directory or any other persistent state.
    if operation=='server.metrics':
        try: return response(operation_id,'succeeded',server_metrics())
        except (Refused,OutcomeUnknown,subprocess.TimeoutExpired,OSError,ValueError,KeyError,IndexError,TypeError,http.client.HTTPException): return response(operation_id,'failed',error='read_failed')
    receipts=BASE / 'receipts'; receipts.mkdir(parents=True,exist_ok=True,mode=0o700)
    if operation=='operation.inspect':
        receipt=load(receipts / (ident(payload.get('operationId')) + '.json'))
        if receipt and receipt.get('state')=='running':
            try: alive=process_start(receipt.get('pid')) == receipt.get('processStart')
            except (OSError,IndexError): alive=False
            if not alive: receipt={**receipt,'state':'unknown'}
        return response(operation_id, 'succeeded', {'receipt':receipt or {'state':'unknown'}})
    if operation in ('server.inspect','app.logs','db.read','app.verify'):
        try: return response(operation_id,'succeeded',perform(operation,payload))
        except (Refused,OutcomeUnknown,subprocess.TimeoutExpired): return response(operation_id,'failed',error='read_failed')
    digest=hashlib.sha256(json.dumps(request,sort_keys=True,separators=(',', ':')).encode()).hexdigest()
    receipt_path=receipts / (operation_id + '.json')
    with (BASE / 'operation.lock').open('a') as lock:
        try: fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: return response(operation_id,'running')
        existing=load(receipt_path)
        if existing:
            check(existing.get('digest')==digest,'operation_id_reused')
            if existing['state']=='running': return response(operation_id,'unknown',error='interrupted_operation')
            return {k:v for k,v in existing.items() if k!='digest'}
        atomic(receipt_path,{**response(operation_id,'running'),'digest':digest,'pid':os.getpid(),'processStart':process_start(os.getpid())})
        try: answer=response(operation_id,'succeeded',perform(operation,payload))
        except (OutcomeUnknown,subprocess.TimeoutExpired) as error: answer=response(operation_id,'unknown',error='operation_outcome_unknown')
        except Refused as error: answer=response(operation_id,'failed',error=str(error))
        except Exception: answer=response(operation_id,'failed',error='runner_failed')
        atomic(receipt_path,{**answer,'digest':digest}); return answer

if __name__=='__main__':
    operation_id=''
    try: result=main()
    except Exception: result=response(operation_id,'failed',error='request_refused')
    print(json.dumps(result,separators=(',',':')))
