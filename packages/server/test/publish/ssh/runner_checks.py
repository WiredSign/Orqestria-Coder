"""No daemon or production server: adversarial tests of the actual installed runner functions."""
import base64, io, hashlib, importlib.util, json, os, pathlib, sys, tempfile, unittest
from unittest.mock import patch
from types import SimpleNamespace

RUNNER=pathlib.Path(sys.argv[1]); sys.argv=['runner.py','target']
spec=importlib.util.spec_from_file_location('runner',RUNNER); runner=importlib.util.module_from_spec(spec); spec.loader.exec_module(runner)

class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(); self.base=pathlib.Path(self.temp.name); runner.BASE=self.base
    def tearDown(self): self.temp.cleanup()
    def file(self,name,content='x'): return {'path':name,'content':base64.b64encode(content.encode()).decode(),'executable':False}
    def db(self,kind='postgres'): runner.atomic(self.base / 'database.json',{'kind':kind,'password':'owner-secret','appPassword':'app-secret'})
    def test_metrics_is_a_bounded_read_without_environment_or_receipts(self):
        request={'targetId':runner.TARGET,'operationId':'c'*64,'operation':'server.metrics','payload':{}}
        with patch.object(runner.os,'geteuid',return_value=0),patch.object(runner.sys,'stdin',io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))),patch.object(runner,'environment') as environment,patch.object(runner,'run') as command:
            response=runner.main()
        self.assertTrue(response['ok']); self.assertEqual(response['result']['targetId'],runner.TARGET)
        self.assertGreater(response['result']['filesystem']['totalBytes'],0)
        self.assertNotIn('container',response['result']); self.assertFalse((self.base/'receipts').exists())
        environment.assert_not_called(); command.assert_not_called()
    def test_metrics_reads_linux_host_memory_and_cpu_without_double_counting_guests(self):
        files={'/proc/stat':'cpu  100 20 30 400 50 6 7 8 9 10\ncpu0 1 2 3 4\n',
            '/proc/meminfo':'MemTotal: 8192 kB\nMemFree: 1024 kB\nMemAvailable: 3072 kB\nCached: 2048 kB\n',
            '/proc/sys/kernel/random/boot_id':'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa\n'}
        original=pathlib.Path.open
        def open_file(path,*args,**kwargs):
            if str(path).startswith('/proc/'):
                self.assertIn(str(path),files);return io.StringIO(files[str(path)])
            return original(path,*args,**kwargs)
        with patch.object(pathlib.Path,'open',open_file),patch.object(runner,'run') as command:
            metrics=runner.server_metrics()
        self.assertEqual(metrics['host'],{'bootId':'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','cpuTotalTicks':621,'cpuIdleTicks':450,'memoryUsedBytes':5*1024*1024,'memoryTotalBytes':8*1024*1024})
        command.assert_not_called()
    def test_metrics_omits_missing_proc_capabilities_without_inventing_zero(self):
        original=pathlib.Path.open
        def open_file(path,*args,**kwargs):
            if str(path).startswith('/proc/'): raise FileNotFoundError()
            return original(path,*args,**kwargs)
        with patch.object(pathlib.Path,'open',open_file): self.assertNotIn('host',runner.server_metrics())
    def test_metrics_keeps_host_ram_when_cpu_is_unavailable_and_rejects_impossible_memory(self):
        original=pathlib.Path.open; memory='MemTotal: 8192 kB\nMemAvailable: 3072 kB\n'
        def open_file(path,*args,**kwargs):
            if str(path)=='/proc/meminfo': return io.StringIO(memory)
            if str(path).startswith('/proc/'): raise FileNotFoundError()
            return original(path,*args,**kwargs)
        with patch.object(pathlib.Path,'open',open_file):
            self.assertEqual(runner.server_metrics()['host'],{'memoryUsedBytes':5*1024*1024,'memoryTotalBytes':8*1024*1024})
            memory='MemTotal: 8192 kB\nMemFree: 1024 kB\n'
            self.assertNotIn('host',runner.server_metrics())
            memory='MemTotal: 8192 kB\nMemAvailable: 8193 kB\n'
            with self.assertRaisesRegex(runner.Refused,'metrics_invalid'):runner.server_metrics()
    def test_metrics_uses_target_owned_running_container_and_cpu_limit(self):
        runner.atomic(self.base/'active.json',{'current':'b'*40})
        owned={'Config':{'Labels':{'org.orqestria.target':runner.TARGET}},'State':{'Running':True},'HostConfig':{'NanoCpus':2_000_000_000,'Memory':1024}}
        stats={'cpu_stats':{'cpu_usage':{'total_usage':300},'system_cpu_usage':1000,'online_cpus':4},'precpu_stats':{'cpu_usage':{'total_usage':200},'system_cpu_usage':500},'memory_stats':{'usage':512,'limit':1024,'stats':{'inactive_file':128}}}
        def command(args,**kwargs):
            self.assertEqual(args,['docker','container','inspect',runner.container('b'*40)])
            self.assertLessEqual(kwargs.get('timeout',180),5)
            return json.dumps([owned])
        with patch.object(runner,'run',side_effect=command),patch.object(runner,'docker_stats',return_value=stats):
            metrics=runner.server_metrics()
        self.assertEqual(metrics['container'],{'cpuPercent':40.0,'memoryUsedBytes':384,'memoryLimitBytes':1024})
        # Nanosecond cumulative counters exceed JS-safe integers on long-running hosts.
        for item in ('cpu_stats','precpu_stats'):
            stats[item]['cpu_usage']['total_usage']+=10**18; stats[item]['system_cpu_usage']+=10**18
        with patch.object(runner,'run',side_effect=command),patch.object(runner,'docker_stats',return_value=stats):
            self.assertEqual(runner.server_metrics()['container']['cpuPercent'],40.0)
        owned['Config']['Labels']['org.orqestria.target']='someone-else'
        with patch.object(runner,'run',side_effect=command),patch.object(runner,'docker_stats') as read:
            with self.assertRaisesRegex(runner.Refused,'resource_not_owned'): runner.server_metrics()
            read.assert_not_called()
    def test_metrics_never_fakes_zero_for_missing_cpu_or_stopped_container(self):
        runner.atomic(self.base/'active.json',{'current':'b'*40})
        owned={'Config':{'Labels':{'org.orqestria.target':runner.TARGET}},'State':{'Running':False},'HostConfig':{}}
        with patch.object(runner,'run',return_value=json.dumps([owned])),patch.object(runner,'docker_stats') as read:
            with self.assertRaisesRegex(runner.Refused,'container_not_running'): runner.server_metrics()
            read.assert_not_called()
        owned['State']['Running']=True
        with patch.object(runner,'run',return_value=json.dumps([owned])),patch.object(runner,'docker_stats',return_value={'memory_stats':{'usage':512,'limit':1024,'stats':{'inactive_file':128}}}):
            with self.assertRaisesRegex(runner.Refused,'metrics_invalid'): runner.server_metrics()
    def test_upload_rejects_traversal_normalization_and_secret_files(self):
        for path in ('../escape','/tmp/escape','a/../escape','a//b','a/.env','a\\b'):
            with self.subTest(path=path), self.assertRaises(runner.Refused): runner.upload({'releaseId':'a'*40,'files':[self.file('Dockerfile','FROM scratch'),self.file(path)]})
            self.assertFalse((self.base / 'escape').exists())
    def test_upload_is_atomic_requires_dockerfile_and_keeps_no_partial_tree(self):
        with self.assertRaises(runner.Refused): runner.upload({'releaseId':'a'*40,'files':[self.file('app.js')]})
        self.assertEqual(list((self.base / 'releases').iterdir()),[])
        result=runner.upload({'releaseId':'a'*40,'files':[self.file('Dockerfile','FROM scratch'),self.file('src/app.js')]})
        self.assertTrue(result['uploaded'])
        with self.assertRaises(runner.Refused): runner.upload({'releaseId':'a'*40,'files':[self.file('Dockerfile')]})
    def test_bootstrap_refuses_insufficient_target_disk_before_effects(self):
        with patch.object(runner,'os_info',return_value={'supported':True}),patch.object(runner.shutil,'disk_usage',return_value=SimpleNamespace(free=1024**3)),patch.object(runner,'run') as commands,patch.object(runner,'install_docker_packages') as installer:
            with self.assertRaisesRegex(runner.Refused,'disk_space'): runner.bootstrap({})
            commands.assert_not_called();installer.assert_not_called()
    def test_server_bootstrap_never_clears_occupied_ports(self):
        with patch.object(runner.shutil,'disk_usage',return_value=SimpleNamespace(free=3*1024**3)), patch.object(runner,'os_info',return_value={'supported':True}), patch.object(runner,'available',return_value=False), patch.object(runner,'port_free',return_value=False), patch.object(runner,'run') as commands:
            with self.assertRaisesRegex(runner.Refused,'ports_occupied'): runner.bootstrap({})
            commands.assert_not_called()
    def test_ready_requires_compose_even_with_an_old_prepared_marker(self):
        runner.atomic(self.base/'prepared',runner.VERSION)
        with patch.object(runner,'available',side_effect=lambda args: args[:2]==['docker','info']),patch.object(runner,'container_exists',return_value=False),patch.object(runner,'port_free',return_value=True),patch.object(runner,'os_info',return_value={'id':'ubuntu','version':'24.04','supported':True}):
            info=runner.inspect()
        self.assertTrue(info['docker']);self.assertFalse(info['compose']);self.assertFalse(info['ready'])
    def test_environment_reports_only_security_updates_and_the_running_runtime(self):
        runner.atomic(self.base/'active.json',{'current':'b'*40})
        apt='\n'.join(['Inst libssl3 [3.0.2-0ubuntu1.10] (3.0.2-0ubuntu1.12 Ubuntu:22.04/jammy-updates, Ubuntu:22.04/jammy-security [amd64])',
            'Inst curl [7.81.0-1] (7.81.0-1ubuntu1.16 Ubuntu:22.04/jammy-updates [amd64])','Conf libssl3 (3.0.2-0ubuntu1.12 Ubuntu:22.04/jammy-security [amd64])'])
        def command(args,**kwargs):
            if args[0]=='apt-get': return apt
            if args[0]=='uname': return '5.15.0-91-generic'
            raise runner.Refused('command_failed')
        container=[{'Config':{'Env':['PATH=/usr/bin','PHP_VERSION=8.3.4','NODE_VERSION=$(rm -rf /)']}}]
        with patch.object(runner,'run',side_effect=command),patch.object(runner,'container_exists',return_value=True),patch.object(runner,'docker_json',return_value=container):
            env=runner.environment()
        self.assertEqual(env['securityUpdates'],[{'name':'libssl3','version':'3.0.2-0ubuntu1.12'}])
        self.assertEqual(env['runtimes'],{'php':'8.3.4'}); self.assertEqual(env['kernel'],'5.15.0-91-generic')
        with patch.object(runner,'run',side_effect=runner.Refused('command_failed')),patch.object(runner,'container_exists',return_value=False):
            env=runner.environment()
        self.assertIsNone(env['securityUpdates']); self.assertEqual(env['runtimes'],{})
    def test_existing_docker_gets_only_missing_compose_before_ready(self):
        installed=False
        def available(args): return installed if args[:3]==['docker','compose','version'] else True
        def install(info,engine):
            nonlocal installed
            self.assertFalse(engine);installed=True
        with patch.object(runner.shutil,'disk_usage',return_value=SimpleNamespace(free=3*1024**3)),patch.object(runner,'available',side_effect=available),patch.object(runner,'container_exists',return_value=False),patch.object(runner,'port_free',return_value=True),patch.object(runner,'os_info',return_value={'id':'ubuntu','version':'24.04','supported':True}),patch.object(runner,'install_docker_packages',side_effect=install) as installer,patch.object(runner,'docker_json',return_value=[{'Labels':{'org.orqestria.target':runner.TARGET}}]),patch.object(runner,'run'):
            self.assertTrue(runner.bootstrap({})['ready']);installer.assert_called_once()
    def test_unhealthy_candidate_never_switches_the_proxy(self):
        version='a'*40; runner.atomic(self.base / ('release-'+version+'.json'),{'port':3000,'domain':'example.com','healthPath':'/'})
        with patch.object(runner,'health',return_value=False), patch.object(runner,'run') as commands:
            with self.assertRaisesRegex(runner.Refused,'health_check_failed'): runner.switch(version,'example.com')
            commands.assert_not_called()
    def test_rollback_and_failed_proxy_switch_preserve_previous_config_and_data(self):
        version='a'*40; (self.base / 'proxy').mkdir(); path=self.base / 'proxy' / 'Caddyfile'; path.write_text('previous config')
        runner.atomic(self.base / ('release-'+version+'.json'),{'port':3000,'domain':'example.com','healthPath':'/'})
        runner.atomic(self.base / 'active.json',{'current':'b'*40,'previous':'c'*40})
        database=self.base / 'database'; database.mkdir(); (database / 'value').write_text('keep')
        calls=[]
        def command(args,**kwargs):
            calls.append(args)
            if 'wget' in args: return '{}'
            return ''
        with patch.object(runner,'health',return_value=True),patch.object(runner,'container_exists',return_value=True),patch.object(runner,'owned'),patch.object(runner,'run',side_effect=command):
            with self.assertRaisesRegex(runner.Refused,'proxy_not_switched'): runner.switch(version,'example.com')
        self.assertEqual(path.read_text(),'previous config'); self.assertEqual((database/'value').read_text(),'keep')
        self.assertEqual(runner.load(self.base/'active.json')['current'],'b'*40)
        self.assertEqual(len([args for args in calls if 'reload' in args]),2)
    def test_database_mutations_require_verified_backup_and_nonempty_filters(self):
        self.db()
        with patch.object(runner,'db_sql') as sql:
            with self.assertRaisesRegex(runner.Refused,'backup_required'): runner.db_data('db.delete',{'table':'users','where':{'id':1}})
            with self.assertRaisesRegex(runner.Refused,'database_filter_required'): runner.db_data('db.delete',{'table':'users','where':{},'backupRequired':False})
            sql.assert_not_called()
    def test_structured_sql_quotes_values_and_refuses_identifier_injection(self):
        for kind in ('postgres','mysql'):
            self.db(kind)
            with patch.object(runner,'db_sql',return_value='') as sql:
                runner.db_data('db.write',{'table':'users','mode':'insert','values':{'name':"'; DROP TABLE users; --"},'backupRequired':False})
                value=sql.call_args[0][0]
                self.assertIn('INSERT INTO',value)
                if kind=='postgres': self.assertIn("E'\\'; DROP TABLE users; --'",value)
                else: self.assertIn('CONVERT(0x',value)
                with self.assertRaises(runner.Refused): runner.db_data('db.read',{'table':'users; DROP TABLE users','columns':['name']})
    def test_restore_refuses_changed_backup_before_any_command(self):
        self.db(); folder=self.base/'backups'; folder.mkdir(); backup='a'*40; path=folder/(backup+'.dump'); path.write_text('original')
        runner.atomic(folder/(backup+'.json'),{'verified':True,'kind':'postgres','sha256':hashlib.sha256(b'original').hexdigest()})
        path.write_text('tampered')
        with patch.object(runner.subprocess,'run') as command:
            with self.assertRaisesRegex(runner.Refused,'backup_invalid'): runner.db_restore({'restoreBackupId':backup,'backupRequired':False})
            command.assert_not_called()
    def test_file_deletion_does_not_follow_a_container_created_link(self):
        data=self.base/'data'; data.mkdir(); external=self.base/'outside'; external.mkdir(); (external/'important').write_text('keep'); (data/'alias').symlink_to(external)
        with self.assertRaises(OSError): runner.files_delete({'paths':['alias/important']})
        self.assertEqual((external/'important').read_text(),'keep')
    def test_cleanup_protects_current_and_previous_before_removing_anything(self):
        runner.atomic(self.base/'active.json',{'current':'b'*40,'previous':'c'*40})
        with patch.object(runner,'run') as command:
            with self.assertRaisesRegex(runner.Refused,'release_protected'): runner.perform('release.cleanup',{'releaseIds':['a'*40,'b'*40]})
            command.assert_not_called()
    def test_timeout_receipt_is_unknown_and_never_dispatched_again(self):
        request={'targetId':runner.TARGET,'operationId':'a'*64,'operation':'db.write','payload':{}}
        def input_stream(): return io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))
        with patch.object(runner.os,'geteuid',return_value=0), patch.object(runner,'process_start',return_value='1'), patch.object(runner,'perform',side_effect=runner.OutcomeUnknown('command_timed_out')) as effect:
            with patch.object(runner.sys,'stdin',input_stream()): self.assertEqual(runner.main()['state'],'unknown')
            with patch.object(runner.sys,'stdin',input_stream()): self.assertEqual(runner.main()['state'],'unknown')
            effect.assert_called_once()
        self.assertEqual(runner.load(self.base/'receipts'/('a'*64+'.json'))['state'],'unknown')
    def test_build_and_start_failures_are_distinct_without_command_output_or_secrets(self):
        for code in ('build_failed','container_start_failed'):
            with self.subTest(code=code),patch.object(runner.subprocess,'run',return_value=runner.subprocess.CompletedProcess(['docker'],1,stdout=b'private-app-secret')):
                with self.assertRaises(runner.Refused) as failure: runner.run(['docker'],error=code)
                self.assertEqual(str(failure.exception),code)
            with patch.object(runner.subprocess,'run',side_effect=runner.subprocess.TimeoutExpired(['docker'],1)):
                with self.assertRaises(runner.OutcomeUnknown): runner.run(['docker'],error=code)
    def test_timed_out_subprocess_is_not_reported_as_known_failure(self):
        with patch.object(runner.subprocess,'run',side_effect=runner.subprocess.TimeoutExpired(['docker'],1)):
            with self.assertRaises(runner.OutcomeUnknown): runner.run(['docker','exec','db','migration'])
    def test_database_prepare_resumes_same_secrets_after_failed_start(self):
        with patch.object(runner,'container_exists',return_value=False), patch.object(runner,'run',side_effect=runner.Refused('command_failed')):
            with self.assertRaises(runner.Refused): runner.db_prepare({'kind':'postgres'})
        original=runner.load(self.base/'database.json'); self.assertTrue(original['initializing'])
        (self.base/'database'/'existing').write_text('preserved')
        with patch.object(runner,'container_exists',return_value=False), patch.object(runner,'run'), patch.object(runner,'db_sql',return_value='1'):
            self.assertTrue(runner.db_prepare({'kind':'postgres'})['ready'])
        current=runner.load(self.base/'database.json'); self.assertEqual(current['password'],original['password']); self.assertEqual(current['appPassword'],original['appPassword']); self.assertFalse(current['initializing'])
        self.assertEqual((self.base/'database'/'existing').read_text(),'preserved')
    def test_read_only_transaction_uses_dedicated_role(self):
        for kind,start in [('postgres','BEGIN READ ONLY;'),('mysql','START TRANSACTION READ ONLY;')]:
            self.db(kind)
            with patch.object(runner,'db_sql',return_value='value') as sql:
                runner.db_data('db.read',{'table':'items','columns':['name']})
                self.assertTrue(sql.call_args.args[0].startswith(start)); self.assertEqual(sql.call_args.kwargs['role'],'oq_read')
    def test_compensation_refuses_changed_active_release_before_effect(self):
        runner.atomic(self.base/'active.json',{'current':'b'*40,'previous':'c'*40})
        with patch.object(runner,'switch') as switch, patch.object(runner,'run') as command:
            with self.assertRaisesRegex(runner.Refused,'compensation_state_changed'): runner.perform('app.compensate',{'candidate':'a'*40,'previous':'c'*40})
            switch.assert_not_called(); command.assert_not_called()
    def test_compensation_restores_exact_previous_or_closes_first_release(self):
        for previous in ('b'*40,None):
            runner.atomic(self.base/'active.json',{'current':'a'*40,'previous':previous})
            with patch.object(runner,'switch',return_value={'releaseId':previous,'url':'https://example.com'}) as switch, patch.object(runner,'container_exists',return_value=True), patch.object(runner,'owned'), patch.object(runner,'run') as command:
                result=runner.perform('app.compensate',{'candidate':'a'*40,'previous':previous,'originalPrevious':'c'*40 if previous else None,'host':'example.com'})
            self.assertTrue(result['compensated']); self.assertEqual(runner.load(self.base/'active.json').get('current'),previous)
            if previous: switch.assert_called_once_with(previous,'example.com'); command.assert_called_once_with(['docker','stop',runner.container('a'*40)])
            else: switch.assert_not_called(); self.assertEqual(command.call_args_list[0].args[0],['docker','rm','--force',runner.PROXY]); self.assertEqual(command.call_args_list[1].args[0],['docker','stop',runner.container('a'*40)])
    def test_created_tables_keep_application_migrations_compatible(self):
        self.db()
        with patch.object(runner,'db_sql') as sql:
            runner.db_schema({'action':'create_table','table':'items','columns':{'id':'integer'},'backupRequired':False})
            self.assertIn('ALTER TABLE \"items\" OWNER TO app',sql.call_args.args[0])
            self.assertEqual(sql.call_args.kwargs['role'],'oq_schema')
    def test_destructive_migration_requires_maintenance_before_any_effect(self):
        with patch.object(runner,'run') as command:
            with self.assertRaisesRegex(runner.Refused,'migration_maintenance_required'): runner.db_migrate({'class':'destructive','command':['drop-database']})
            command.assert_not_called()
    def test_no_arbitrary_command_or_dns_operation(self):
        for op in ('shell','docker.exec','domain.configure','system.run'):
            with self.assertRaisesRegex(runner.Refused,'operation_not_supported'): runner.perform(op,{'command':'rm -rf /'})

unittest.main(argv=['runner_checks'],verbosity=2)
