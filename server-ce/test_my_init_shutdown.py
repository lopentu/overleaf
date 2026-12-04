"""Inert exact-source shutdown contract checks, no process or Docker actions."""
from __future__ import annotations
import ast
import importlib.util
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest import TestCase, main

HERE=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('qualify',HERE/'qualify-my-init-shutdown.py')
assert spec and spec.loader
qualify=importlib.util.module_from_spec(spec);spec.loader.exec_module(qualify)
ORIGINAL=Path(os.environ.get('LOPE_MY_INIT_FIXTURE','/usr/sbin/my_init')).read_bytes()
CHANGED=qualify.transform(ORIGINAL)
TREE=ast.parse(CHANGED,feature_version=(3,10))
DEFS={node.name:node for node in TREE.body if isinstance(node,(ast.FunctionDef,ast.ClassDef))}


def extract(*names):
    return compile(ast.Module(body=[DEFS[name] for name in names],type_ignores=[]),'synthetic-init','exec')


def top_level():
    start=next(i for i,node in enumerate(TREE.body) if isinstance(node,ast.Assign)
               and any(isinstance(t,ast.Name) and t.id=='normal_shutdown_requested' for t in node.targets))
    return compile(ast.Module(body=TREE.body[start:],type_ignores=[]),'synthetic-init','exec')


class ShutdownTests(TestCase):
    def outcome(self,kind,*,completed=True,forced=False,normal_args=True):
        marker=[]
        env={'sys':sys,'exit':sys.exit,'info':marker.append,'warn':lambda *_:None,
             'shutdown_completed':completed,'shutdown_failed':False,'KILL_ALL_PROCESSES_TIMEOUT':55,
             'args':SimpleNamespace(kill_all_on_exit=True,skip_runit=False,skip_startup_files=False,
                                    main_command=[] if normal_args else ['test'])}
        exec(extract('ShutdownRequested'),env)
        def fake_main(_):
            if kind=='signal':raise env['ShutdownRequested']('SIGTERM')
            if kind=='hook':raise SystemExit(1)
            if kind=='other':raise KeyboardInterrupt('SIGINT')
        def cleanup(_):env['shutdown_failed']=env['shutdown_failed'] or forced
        env.update(main=fake_main,kill_all_processes=cleanup)
        with self.assertRaises(SystemExit) as exc:exec(top_level(),env)
        return exc.exception.code,marker
    def test_normal_sigterm_all_stages_complete(self):
        self.assertEqual(self.outcome('signal'),(0,['LOPE_INIT_GRACEFUL_SHUTDOWN_COMPLETE']))
    def test_failed_hooks_retain_nonzero(self):
        self.assertEqual(self.outcome('hook'),(1,[]))
        self.assertEqual(self.outcome('signal',completed=False),(2,[]))
    def test_forced_or_abort_remains_nonzero(self):
        self.assertEqual(self.outcome('signal',forced=True),(2,[]))
        self.assertEqual(self.outcome('other'),(2,[]))
        self.assertEqual(self.outcome('signal',normal_args=False),(2,[]))
    def test_checked_soft_stop_failure_never_qualifies_after_fallback(self):
        calls=[]
        def system(command):
            calls.append(command)
            return 1 if len(calls)==1 else 0
        env={'shutdown_failed':False,'debug':lambda *_:None,'warn':lambda *_:None,
             'os':SimpleNamespace(system=system),'KILL_PROCESS_TIMEOUT':55}
        exec(extract('shutdown_runit_services'),env);env['shutdown_runit_services']()
        self.assertTrue(env['shutdown_failed'])
        self.assertIn(' stop ',calls[0]);self.assertIn(' force-stop ',calls[1])
    def test_pre_shutdown_hook_completion_record(self):
        calls=[];hooks=['00_close_site','01_flush_document_updater','02_flush_project_history']
        env={'listdir':lambda _:hooks,'is_exe':lambda _:True,'debug':lambda *_:None,
             'info':lambda *_:None,'run_command_killable':calls.append}
        exec(extract('run_pre_shutdown_scripts'),env)
        self.assertEqual(env['run_pre_shutdown_scripts'](),set(hooks))
        self.assertEqual(len(calls),3)
        env['is_exe']=lambda p:not p.endswith('02_flush_project_history')
        self.assertNotEqual(env['run_pre_shutdown_scripts'](),set(hooks))
    def test_refuse_unreviewed_upstream(self):
        with self.assertRaisesRegex(ValueError,'unreviewed'):
            qualify.transform(ORIGINAL+b'\n')


if __name__=='__main__':main()
