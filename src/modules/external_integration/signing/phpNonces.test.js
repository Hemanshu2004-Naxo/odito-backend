import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { getLeadCaptureSourceDir } from '../service/leadCapturePackage.js';
import { PHP, skipWithoutPhp } from '../../../testing/localPhp.js';

/**
 * The plugin's nonce store (class-odito-nonces.php) with a stand-in for $wpdb, which answers like WordPress on MySQL:
 * the number of rows the INSERT added, or false on an error. The insert itself runs in the plugin's live checks (tests/live).
 */
const skip = skipWithoutPhp(import.meta.url);
const CODE = String.raw`define('ABSPATH', $argv[1].'/none/'); $GLOBALS['deleted']=array();
function wp_rand(){ return 2; } function delete_option($n){ $GLOBALS['deleted'][]=$n; }
class Fake_Wpdb { public $prefix='wp_'; public $sql=array(); public $answer; function suppress_errors($x){ return false; } function prepare($q,...$a){ return vsprintf(str_replace('%s',"'%s'",$q),$a); } function query($q){ $this->sql[]=$q; return $this->answer; } }
require $argv[1].'/includes/class-odito-nonces.php'; $wpdb=new Fake_Wpdb; $o=array();
foreach (array(1,0,false,'1','0') as $a) { $wpdb->answer=$a; $GLOBALS['deleted']=array(); $wpdb->sql=array(); $o[]=array(Odito_Nonces::claim(str_repeat('a',32)),$wpdb->sql,$GLOBALS['deleted']); }
echo json_encode($o);`;

describe('one request number, used once', { skip }, () => {
  test('one row added: first use; no row added (duplicate): refused; an error: not stored, never "first use"', () => {
    const r = spawnSync(PHP, ['-d', 'display_errors=stderr', '-r', CODE, getLeadCaptureSourceDir().replaceAll('\\', '/')], { encoding: 'utf8' });
    assert.equal(r.stderr, '');
    const got = JSON.parse(r.stdout);
    assert.deepEqual(got.map(([result]) => result), [true, false, null, true, false]);
    for (const [, sql] of got) {
      assert.equal(sql.length, 1, 'a single statement: no look-up first, so two requests cannot both find it free');
      assert.match(sql[0], /^INSERT IGNORE INTO wp_odito_nonces \(nonce, created_at\) VALUES \('a{32}', \d{10}\)$/);
    }
    assert.deepEqual(got[2][2], ['odito_db_version'], 'after an error the table is created again on the next request');
  });
});
