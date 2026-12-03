from contextlib import redirect_stderr
import importlib.util
import io
from pathlib import Path
import plistlib
import shutil
import struct
import subprocess
import tempfile
import unittest
from unittest.mock import call, patch
import uuid

spec = importlib.util.spec_from_file_location('rebuild', Path(__file__).parents[1] / 'rebuild-marilyst.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
REAL_ELECTRON = next((base / 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'
                      for base in (m.ELECTRON, m.ROOT)
                      if (base / 'node_modules/electron/dist/Electron.app').exists()), Path('/nonexistent'))


class SafeInstallTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.app('build/Marilyst.app', b'new archive')
        self.target = self.app('installed/Marilyst.app', b'previous archive')
        self.work = self.root / 'caches/Marilyst-backups.noindex'
        backup_dir = patch.object(m, 'BACKUP_DIR', self.work)
        backup_dir.start()
        self.addCleanup(backup_dir.stop)

    def app(self, name, content):
        app = self.root / name
        (app / 'Contents/Resources').mkdir(parents=True)
        (app / 'Contents/Resources/app.asar').write_bytes(content)
        with (app / 'Contents/Info.plist').open('wb') as f:
            plistlib.dump({'CFBundleIdentifier': m.BUNDLE_ID, 'CFBundleName': 'Marilyst'}, f)
        return app

    def verify(self, app):
        m.bundle_info(app)
        return m.digest(app / 'Contents/Resources/app.asar')

    def install(self, **options):
        return m.install_app(self.source, self.target, verify=options.pop('verify', self.verify), copy=options.pop('copy', shutil.copytree), **options)

    def test_replacement_preserves_original_and_allows_another_install(self):
        first = self.install(stamp='first')
        self.assertEqual((Path(first['backup']) / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')
        self.assertEqual(self.verify(self.target), self.verify(self.source))
        second = self.install(stamp='second')
        self.assertNotEqual(first['backup'], second['backup'])
        self.assertTrue(Path(first['backup']).exists())
        self.assertFalse(second['restarted'])

    def test_stage_validation_failure_leaves_current_app_untouched(self):
        def verify(app):
            if 'install-' in app.name:
                raise RuntimeError('invalid signature')
            return self.verify(app)
        with self.assertRaisesRegex(RuntimeError, 'invalid signature'):
            self.install(verify=verify, stamp='bad')
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')
        self.assertTrue((self.work / 'Marilyst-install-bad.app').exists())

    def test_post_swap_failure_restores_previous_app_and_retains_failed_bundle(self):
        def verify(app):
            if app == self.target:
                raise RuntimeError('post-swap failure')
            return self.verify(app)
        with self.assertRaisesRegex(RuntimeError, 'post-swap failure'):
            self.install(verify=verify, stamp='rollback')
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')
        self.assertTrue((self.work / 'Marilyst-failed-rollback.app').exists())

    def test_rename_failure_retries_then_restores_previous_app(self):
        attempts = []
        def rename(a, b):
            if a.name.startswith('Marilyst-install-'):
                attempts.append(a)
                raise OSError('destination unavailable')
            a.rename(b)
        with patch.object(m.time, 'sleep'), self.assertRaises(OSError):
            self.install(rename=rename, stamp='retry')
        self.assertEqual(len(attempts), 3)
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')

    def test_wrong_bundle_identity_and_concurrent_install_fail_closed(self):
        info = self.source / 'Contents/Info.plist'
        with info.open('wb') as f:
            plistlib.dump({'CFBundleIdentifier': 'another.app', 'CFBundleName': 'Marilyst'}, f)
        with self.assertRaisesRegex(RuntimeError, 'identity'):
            self.install()
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')
        self.app('other/Marilyst.app', b'valid')
        self.source = self.root / 'other/Marilyst.app'
        (self.target.parent / '.Marilyst-install.lock').mkdir()
        with self.assertRaises(FileExistsError):
            self.install()

    def test_changed_copy_is_not_installed(self):
        def copy(a, b):
            shutil.copytree(a, b)
            (b / 'Contents/Resources/app.asar').write_bytes(b'damaged copy')
        with self.assertRaisesRegex(RuntimeError, 'differs'):
            self.install(copy=copy)
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')

    def test_failure_after_backup_rename_restores_visible_app(self):
        def rename(a, b):
            a.rename(b)
            if a == self.target:
                raise RuntimeError('failure after backup')
        with self.assertRaisesRegex(RuntimeError, 'failure after backup'):
            self.install(rename=rename, stamp='backup-failure')
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')

    def test_no_extra_app_bundles_are_left_next_to_the_installed_app(self):
        # Hidden copies in /Applications share the bundle id and made macOS
        # re-ask for Documents access every few minutes.
        first = self.install(stamp='one')
        self.install(stamp='two')
        self.assertEqual(sorted(p.name for p in self.target.parent.glob('*.app')), ['Marilyst.app'])
        self.assertEqual(Path(first['backup']).parent, self.work)
        self.assertEqual(first['bundleId'], 'com.nimbalyst.marilyst')

    def test_replaces_an_install_that_still_has_the_legacy_bundle_id(self):
        with (self.target / 'Contents/Info.plist').open('wb') as f:
            plistlib.dump({'CFBundleIdentifier': 'com.nimbalyst.electron', 'CFBundleName': 'Marilyst'}, f)
        self.install(stamp='legacy')
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'new archive')
        with self.assertRaisesRegex(RuntimeError, 'identity'):
            self.verify(self.work / 'Marilyst-backup-legacy.app')  # the legacy id is accepted only for the replaced bundle

    def test_work_dir_on_another_volume_fails_before_touching_anything(self):
        real_stat = m.os.stat
        def stat(path, *args, **kwargs):
            result = real_stat(path, *args, **kwargs)
            if Path(path) == self.work:
                return m.os.stat_result((*result[:2], result.st_dev + 1, *result[3:]))
            return result
        with patch.object(m.os, 'stat', stat), self.assertRaisesRegex(RuntimeError, 'different volumes'):
            self.install(stamp='exdev')
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')
        self.assertEqual(list(self.work.iterdir()), [])

    def test_signing_uses_the_stable_identity_not_ad_hoc(self):
        with patch.object(m, 'run') as run:
            m.sign_bundle(self.source)
        command = list(map(str, run.call_args[0][0]))
        self.assertEqual(command[command.index('--sign') + 1], 'Marilyst Local Signing')

    def test_signing_identity_is_created_once(self):
        commands = []
        present = iter([False, True])
        self.assertTrue(m.ensure_signing_identity(exists=lambda: next(present), quiet_run=lambda c: commands.append(list(map(str, c)))))
        self.assertEqual([c[:2] for c in commands], [['/usr/bin/openssl', 'req'], ['/usr/bin/openssl', 'pkcs12'], ['/usr/bin/security', 'import']])
        self.assertIn('/usr/bin/codesign', commands[2])
        commands.clear()
        self.assertFalse(m.ensure_signing_identity(exists=lambda: True, quiet_run=lambda c: commands.append(c)))
        self.assertEqual(commands, [])

    def test_refuses_a_symlink_destination(self):
        alias = self.target.parent / 'Alias.app'
        alias.symlink_to(self.target, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, 'symlink'):
            m.install_app(self.source, alias, verify=self.verify, copy=shutil.copytree)
        self.assertEqual((self.target / 'Contents/Resources/app.asar').read_bytes(), b'previous archive')


class LaunchServicesTests(unittest.TestCase):
    BACKUP = '/Users/test/Library/Caches/Marilyst-backups.noindex/Marilyst-backup-test.app'
    UNREGISTER = ['/System/Library/Frameworks/CoreServices.framework/Frameworks/'
                  'LaunchServices.framework/Support/lsregister', '-u']

    def test_unregisters_packaged_app_and_backup(self):
        with patch.object(m, 'run') as run:
            m.unregister_local_apps(m.APP, self.BACKUP)
        self.assertEqual(run.call_args_list, [call(self.UNREGISTER + [m.APP]), call(self.UNREGISTER + [self.BACKUP])])

    def test_skips_missing_backup(self):
        with patch.object(m, 'run') as run:
            m.unregister_local_apps(m.APP, None)
        run.assert_called_once_with(self.UNREGISTER + [m.APP])

    def test_ignores_unregister_errors_and_still_attempts_backup(self):
        for error in (OSError('lsregister unavailable'), subprocess.CalledProcessError(1, self.UNREGISTER)):
            with self.subTest(error=error), patch.object(m, 'run', side_effect=[error, None]) as run:
                m.unregister_local_apps(m.APP, self.BACKUP)
                self.assertEqual(run.call_args_list, [call(self.UNREGISTER + [m.APP]), call(self.UNREGISTER + [self.BACKUP])])


class ToolchainTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_warns_before_rebuilding_on_a_low_space_volume(self):
        for free_gib, expect_warning in ((11, True), (25, False)):
            with self.subTest(free_gib=free_gib), patch.object(m.shutil, 'disk_usage') as usage:
                usage.return_value.free = free_gib * 1024 ** 3
                stderr = io.StringIO()
                with redirect_stderr(stderr):
                    m.warn_if_low_disk_space(self.root)
                usage.assert_called_once_with(self.root)
                self.assertEqual(bool(stderr.getvalue()), expect_warning)
                if expect_warning:
                    self.assertIn('11.0 GiB available', stderr.getvalue())

    def sdk(self, name, version):
        sdk = self.root / name
        interface = sdk / 'usr/lib/swift/Swift.swiftmodule/arm64e-apple-macos.swiftinterface'
        interface.parent.mkdir(parents=True)
        interface.write_text('// swift-interface-format-version: 1.0\n// swift-compiler-version: Apple Swift version ' + version + '\n')
        return sdk

    def test_uses_actual_mjs_launcher_when_corepack_cjs_path_is_dangling(self):
        launcher = self.root / '12.9.1/bin/pnpm.mjs'
        launcher.parent.mkdir(parents=True)
        launcher.write_text('launcher')
        self.assertEqual(m.choose_pnpm_launcher('12.9.1', [self.root]), launcher)
        with self.assertRaisesRegex(RuntimeError, 'No packages were installed'):
            m.choose_pnpm_launcher('13.0.0', [self.root])

    def test_rejects_newer_sdk_and_selects_installed_compatible_sdk(self):
        incompatible = self.sdk('MacOSX15.0.sdk', '6.0')
        compatible = self.sdk('MacOSX14.5.sdk', '5.10')
        self.assertEqual(m.choose_sdk((5, 10), [incompatible, compatible]), compatible)
        with self.assertRaisesRegex(RuntimeError, 'No SDK compatible'):
            m.choose_sdk((5, 10), [incompatible])
        self.assertEqual(m.choose_sdk((6, 0), [incompatible, compatible]), incompatible)

    def test_stable_provenance_does_not_invalidate_cache_on_every_invocation(self):
        file = self.root / 'toolchain.json'
        m.write_if_changed(file, '{"sdk":"14.5"}')
        timestamp = file.stat().st_mtime_ns
        m.write_if_changed(file, '{"sdk":"14.5"}')
        self.assertEqual(file.stat().st_mtime_ns, timestamp)
        m.write_if_changed(file, '{"sdk":"15.0"}')
        self.assertEqual(file.read_text(), '{"sdk":"15.0"}')

    def test_swift_6_overlay_requires_both_module_maps(self):
        sdk = self.sdk('MacOSX15.0.sdk', '6.0')
        (sdk / 'SDKSettings.json').write_text('{}')
        (self.root / '.nvmrc').write_text('v22')
        (self.root / 'package.json').write_text('{"packageManager":"pnpm@12.9.1"}')
        compiler = self.root / 'clt/usr/bin/swiftc'
        maps = compiler.parent.parent / 'include/swift'
        maps.mkdir(parents=True)
        legacy = maps / 'module.modulemap'
        legacy.touch()
        bridging = maps / 'bridging.modulemap'
        cache = self.root / 'cache'
        cache.mkdir()
        for has_bridging in (False, True):
            if has_bridging:
                bridging.touch()
            with self.subTest(has_bridging=has_bridging), \
                    patch.object(m, 'ROOT', self.root), patch.object(m, 'CACHE', cache), \
                    patch.dict(m.os.environ, {'NVM_DIR': str(self.root), 'NIMBALYST_SWIFT_SDK': str(sdk)}), \
                    patch.object(m.shutil, 'which', return_value='/usr/bin/node'), \
                    patch.object(m, 'choose_pnpm_launcher', return_value=self.root / 'pnpm.mjs'), \
                    patch.object(m.subprocess, 'check_output', side_effect=[
                        'v22.0.0', '12.9.1', 'Apple Swift version 6.0', str(sdk), str(compiler),
                    ]):
                _, _, env = m.prepare_toolchain()
                self.assertEqual('NIMBALYST_LOCAL_SWIFT_OVERLAY' in env, has_bridging)


def thin_macho(uuid_bytes, extra_cmds=b''):
    segment = struct.pack('<II', 0x19, 16) + bytes(8)  # LC_SEGMENT_64 stub
    lc_uuid = struct.pack('<II', 0x1b, 24) + uuid_bytes
    cmds = segment + extra_cmds + lc_uuid
    ncmds = 2 + (1 if extra_cmds else 0)
    header = struct.pack('<IiiIIIII', 0xfeedfacf, 0x0100000c, 0, 2, ncmds, len(cmds), 0, 0)
    return header + cmds + b'body'


class MachOUuidTests(unittest.TestCase):
    STOCK = uuid.UUID('4c4c44c3-5555-3144-a15c-347b7fdcc1e9')

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_replaces_stock_uuid_deterministically_and_keeps_rest_of_file(self):
        first, second = self.root / 'a/Marilyst', self.root / 'b/Marilyst'
        for file in (first, second):
            file.parent.mkdir()
            file.write_bytes(thin_macho(self.STOCK.bytes))
        old, new = m.unique_macho_uuid(first)
        _, again = m.unique_macho_uuid(second)
        self.assertEqual(old, self.STOCK)
        self.assertNotEqual(new, self.STOCK)
        self.assertEqual(new, again)
        patched = first.read_bytes()
        self.assertEqual(len(patched), len(thin_macho(self.STOCK.bytes)))
        self.assertIn(new.bytes, patched)
        self.assertNotIn(self.STOCK.bytes, patched)

    def test_helpers_with_same_stock_uuid_get_distinct_uuids(self):
        main, helper = self.root / 'Marilyst', self.root / 'Marilyst Helper'
        main.write_bytes(thin_macho(self.STOCK.bytes))
        helper.write_bytes(thin_macho(self.STOCK.bytes))
        self.assertNotEqual(m.unique_macho_uuid(main)[1], m.unique_macho_uuid(helper)[1])

    def test_rejects_fat_or_uuidless_binaries_without_writing(self):
        fat = self.root / 'fat'
        fat.write_bytes(struct.pack('>I', 0xcafebabe) + bytes(64))
        with self.assertRaisesRegex(RuntimeError, 'thin 64-bit'):
            m.unique_macho_uuid(fat)
        bare = self.root / 'bare'
        header = struct.pack('<IiiIIIII', 0xfeedfacf, 0x0100000c, 0, 2, 1, 16, 0, 0)
        original = header + struct.pack('<II', 0x19, 16) + bytes(8)
        bare.write_bytes(original)
        with self.assertRaisesRegex(RuntimeError, 'No LC_UUID'):
            m.unique_macho_uuid(bare)
        self.assertEqual(bare.read_bytes(), original)

    def test_bundle_executables_covers_main_app_and_helpers(self):
        app = self.root / 'Marilyst.app'
        for bundle, name in ((app, 'Marilyst'), (app / 'Contents/Frameworks/Marilyst Helper (GPU).app', 'Marilyst Helper (GPU)')):
            (bundle / 'Contents').mkdir(parents=True)
            (bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleExecutable': name}))
        names = [p.name for p in m.bundle_executables(app)]
        self.assertEqual(names, ['Marilyst', 'Marilyst Helper (GPU)'])

    @unittest.skipUnless(REAL_ELECTRON.exists(), 'dev Electron.app not installed')
    def test_real_electron_executable_reads_back_new_uuid_and_still_signs(self):
        copy = self.root / 'Electron'
        shutil.copy2(REAL_ELECTRON, copy)
        old, new = m.unique_macho_uuid(copy)
        dump = subprocess.check_output(['/usr/bin/dwarfdump', '--uuid', copy], text=True)
        self.assertIn(str(new).upper(), dump)
        self.assertNotIn(str(old).upper(), dump)
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', copy], check=True, capture_output=True)
        subprocess.run(['/usr/bin/codesign', '--verify', '--strict', copy], check=True, capture_output=True)


if __name__ == '__main__':
    unittest.main()
