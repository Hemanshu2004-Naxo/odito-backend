import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { signRequest } from './requestSignature.js';
import { getLeadCaptureSourceDir } from '../service/leadCapturePackage.js';
import { PHP, skipWithoutPhp } from '../../../testing/localPhp.js';

/** The plugin's gate (class-odito-signed-auth.php) with a minimal stand-in for WordPress: which checks run, in which order. */
const PLUGIN = getLeadCaptureSourceDir().replaceAll('\\', '/');
const skip = skipWithoutPhp(import.meta.url);
const ID = { pluginId: 'plugin-1', keyId: 'k_1', key: 'test-key-not-a-secret-0123456789abcdefghijk' };

const STUBS = String.raw`
define('ABSPATH','x'); define('ODITO_VERSION','9.9.9'); $in=json_decode(stream_get_contents(STDIN),true); $GLOBALS['log']=array(); $GLOBALS['user']=0; $GLOBALS['hooks']=array();
function add_filter($h){ $GLOBALS['hooks'][]=$h; } function add_action($h){ $GLOBALS['hooks'][]=$h; } function __($t){ return $t; } function wp_unslash($v){ return $v; }
function is_wp_error($x){ return $x instanceof WP_Error; } function get_current_user_id(){ return $GLOBALS['user']; } function wp_set_current_user($u){ $GLOBALS['user']=$u; $GLOBALS['log'][]="user:$u"; } function get_post_types(){ return array(); }
class WP_Error { public $code; public $data; function __construct($c,$m,$d){ $this->code=$c; $this->data=$d; } }
class Req { public $r; function __construct($r){ $this->r=$r; } function get_header($n){ return $this->r['headers'][$n] ?? null; } function get_method(){ return $this->r['method']; } function get_route(){ return $this->r['route']; } function get_query_params(){ return $this->r['query']; } function get_body(){ return $this->r['body']; } }
class Res { public $h=array(); function header($k,$v){ $this->h[$k]=$v; } }
class Odito_Connection { static function is_connected(){ return $GLOBALS['in']['connected']; } static function get_credentials(){ return array('plugin_id'=>'plugin-1','secret'=>'s'); } }
class Odito_Signing { static function get_key($id){ $GLOBALS['log'][]='key'; return 'k_1'===$id ? $GLOBALS['in']['key'] : null; } static function note_used(){ $GLOBALS['log'][]='used'; } static function get_admin_id(){ $GLOBALS['log'][]='admin'; return $GLOBALS['in']['admin']; } }
class Odito_Nonces { static function claim(){ $GLOBALS['log'][]='nonce'; return $GLOBALS['in']['nonce']; } }
foreach(array('signature','route-policy','signed-auth') as $f) require $argv[1]."/includes/class-odito-$f.php";
Odito_Signed_Auth::init(); $q=new Req($in['request']); $_SERVER['REQUEST_METHOD']=$in['request']['method']; if($in['http']) $_SERVER['HTTP_X_ODITO_SIGNATURE']=$in['request']['headers']['x_odito_signature'];
$auth=Odito_Signed_Auth::leave_decision_to_gate('blocked'); $r=Odito_Signed_Auth::gate(null,null,$q); $during=$GLOBALS['user']; $res=Odito_Signed_Auth::finish(new Res,null,$q);
echo json_encode(array('code'=>is_wp_error($r)?$r->code:null,'data'=>is_wp_error($r)?$r->data:null,'log'=>$GLOBALS['log'],'during'=>$during,'after'=>$GLOBALS['user'],'headers'=>$res->h,'auth'=>$auth,'hooks'=>array_values(array_unique($GLOBALS['hooks']))));`;

function run({ method = 'GET', route = '/odito/v1/status', body = '', headers = {}, sign = {}, ...env } = {}) {
  const signed = signRequest({ ...ID, method, path: `/wp-json${route}`, body, ...sign }).headers;
  const lower = Object.fromEntries(Object.entries({ ...signed, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }).map(([k, v]) => [k.toLowerCase().replaceAll('-', '_'), v]));
  const input = { connected: true, key: ID.key, admin: 7, nonce: true, http: true, ...env, request: { method, route, query: {}, body, headers: lower } };
  const file = path.join(fs.mkdtempSync(path.join(process.env.TEMP || '.', 'odito-gate-')), 'gate.php');
  fs.writeFileSync(file, `<?php ${STUBS}`);
  const r = spawnSync(PHP, ['-d', 'display_errors=stderr', file, PLUGIN], { input: JSON.stringify(input), encoding: 'utf8' });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  assert.equal(r.stderr, '');
  return JSON.parse(r.stdout);
}

describe('the gate for signed requests', { skip }, () => {
  test('a valid request runs as the administrator, and only until it is answered', () => {
    const r = run();
    assert.equal(r.code, null);
    assert.deepEqual(r.log, ['key', 'nonce', 'used', 'admin', 'user:7', 'user:0']);
    assert.deepEqual([r.during, r.after, r.headers['X-Odito-Plugin']], [7, 0, '9.9.9']);
  });

  test('each failure stops the later checks; the nonce is stored only after the signature; nobody is switched to', () => {
    const cases = [
      [{ connected: false }, 'odito_unknown_plugin', []],
      [{ headers: { 'X-Odito-Key-Id': 'k_2' } }, 'odito_unknown_key', ['key']],
      [{ sign: { timestamp: Math.floor(Date.now() / 1000) - 400 } }, 'odito_timestamp_invalid', ['key']],
      [{ sign: { key: 'another-key' } }, 'odito_signature_invalid', ['key']],
      [{ headers: { 'X-Odito-Nonce': 'A'.repeat(32) } }, 'odito_signature_invalid', ['key']],
      [{ nonce: false }, 'odito_nonce_reused', ['key', 'nonce']],
      [{ nonce: null }, 'odito_storage_error', ['key', 'nonce']],
      [{ method: 'POST', route: '/wp/v2/users', body: '{"username":"x"}' }, 'odito_route_not_allowed', ['key', 'nonce']],
      [{ admin: 0 }, 'odito_reconnect_required', ['key', 'nonce', 'used', 'admin']],
    ];
    for (const [input, code, log] of cases) {
      const r = run(input);
      assert.equal(r.code, code);
      assert.deepEqual(r.log, log, code);
      assert.deepEqual([r.during, r.after], [0, 0], code);
      assert.equal(r.headers['X-Odito-Plugin'], '1', code);
      if (code === 'odito_timestamp_invalid') assert.ok(Math.abs(r.data.server_time - Date.now() / 1000) < 30);
    }
  });

  test('a request that did not arrive signed over HTTP is left alone', () => {
    const r = run({ http: false });
    assert.deepEqual([r.code, r.log, r.auth, r.headers], [null, [], 'blocked', []]);
  });

  test('disconnecting needs no administrator and switches to nobody', () => {
    const r = run({ method: 'POST', route: '/odito/v1/disconnect', admin: 0 });
    assert.deepEqual([r.code, r.during], [null, 0]);
    assert.ok(!r.log.includes('admin'));
  });

  test('it is attached to the REST API only, and nothing else in the plugin switches users', () => {
    const { hooks } = run();
    assert.ok(hooks.length && hooks.every((h) => h.startsWith('rest_')), hooks.join());
    const files = fs.readdirSync(PLUGIN, { recursive: true }).map(String).filter((f) => f.endsWith('.php') && /wp_set_current_user|wp_set_auth_cookie|determine_current_user/.test(fs.readFileSync(path.join(PLUGIN, f), 'utf8')));
    assert.deepEqual(files.map((f) => path.basename(f)), ['class-odito-signed-auth.php']);
  });
});
