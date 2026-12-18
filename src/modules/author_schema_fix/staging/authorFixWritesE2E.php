<?php
/**
 * STAGING-ONLY check of the Bridge 1.9.0 Author & Schema Auto-Fix writes and the 1.10.0 author profile / author box, in-process through rest_do_request
 * against the disposable local WordPress. Never run it against a production site.
 *
 *   .tools/php/php.exe .tools/wp-cli.phar --path=.tools/wordpress eval-file odito_backend/src/modules/author_schema_fix/staging/authorFixWritesE2E.php
 *
 * Creates its own admin, author and posts and deletes them at the end (with their meta and revisions).
 * Rendering under Rank Math / Yoast / no SEO plugin is checked over HTTP by authorFixNodeE2E.mjs.
 */

use Odito\SeoBridge\Schema_Overrides;
use Odito\SeoBridge\Heading_Ops;
use Odito\SeoBridge\Author_Profile;

$GLOBALS['odito_checks'] = 0;
$GLOBALS['odito_failed'] = 0;
function check( $label, $ok, $detail = '' ) {
	$GLOBALS['odito_checks']++;
	if ( ! $ok ) {
		$GLOBALS['odito_failed']++;
	}
	echo ( $ok ? '  PASS ' : '  FAIL ' ) . $label . ( $ok || '' === $detail ? '' : ' :: ' . ( is_string( $detail ) ? $detail : wp_json_encode( $detail ) ) ) . "\n";
}
function call( $method, $route, $params = array() ) {
	$r = new WP_REST_Request( $method, '/odito/v1' . $route );
	foreach ( $params as $k => $v ) {
		$r->set_param( $k, $v );
	}
	$res = rest_do_request( $r );
	return array( $res->get_status(), $res->get_data() );
}

$made_posts = array();
$made_users = array();
$made_attachments = array();
$made_terms = array();
try {
	check( 'bridge 1.10.0 loaded', version_compare( ODITO_SEO_BRIDGE_VERSION, '1.10.0', '>=' ), ODITO_SEO_BRIDGE_VERSION );
	$admin = wp_insert_user( array( 'user_login' => 'odito_e2e_admin_' . wp_generate_password( 6, false ), 'user_pass' => wp_generate_password( 24 ), 'user_email' => 'odito-e2e-a' . wp_generate_password( 6, false ) . '@example.test', 'role' => 'administrator' ) );
	$author = wp_insert_user( array( 'user_login' => 'odito_e2e_author_' . wp_generate_password( 6, false ), 'user_pass' => wp_generate_password( 24 ), 'user_email' => 'odito-e2e-b' . wp_generate_password( 6, false ) . '@example.test', 'role' => 'author', 'display_name' => 'Jane Smith' ) );
	$editor = wp_insert_user( array( 'user_login' => 'odito_e2e_editor_' . wp_generate_password( 6, false ), 'user_pass' => wp_generate_password( 24 ), 'user_email' => 'odito-e2e-c' . wp_generate_password( 6, false ) . '@example.test', 'role' => 'editor' ) );
	$made_users = array( $admin, $author, $editor );
	wp_set_current_user( $admin );

	// ── schema overrides ───────────────────────────────────────────────────────────────────
	$post = wp_insert_post( array( 'post_title' => 'Odito E2E schema', 'post_status' => 'publish', 'post_author' => $author, 'post_content' => '<!-- wp:paragraph --><p>x</p><!-- /wp:paragraph -->' ) );
	$made_posts[] = $post;
	$url = get_permalink( $post );
	$article_ops = array( array( 'op' => 'schema_evidence.update', 'entity' => 'article', 'node_id' => $url . '#article', 'match' => 'id', 'create' => true, 'fields' => array( 'headline' => 'Odito E2E schema', 'author' => array( '@id' => home_url( '/author/jane/' ) ) ) ) );

	list( $st, $d ) = call( 'PUT', "/schema-overrides/$post", array( 'issue_key' => 'article_schema', 'ops' => $article_ops, 'expected_entry_hash' => '' ) );
	check( 'PUT override 200', 200 === $st, $d );
	$h1 = $d['entry_hash'];
	check( 'cache purge reported', in_array( 'object_cache', $d['purged'], true ), $d['purged'] );
	list( $st, $d ) = call( 'PUT', "/schema-overrides/$post", array( 'issue_key' => 'article_schema', 'ops' => $article_ops, 'expected_entry_hash' => '' ) );
	check( 'same PUT again = alreadyApplied (idempotent retry)', 200 === $st && true === $d['operation']['alreadyApplied'], $d );
	$changed = $article_ops;
	$changed[0]['fields']['headline'] = 'Other';
	list( $st, $d ) = call( 'PUT', "/schema-overrides/$post", array( 'issue_key' => 'article_schema', 'ops' => $changed, 'expected_entry_hash' => '' ) );
	check( 'PUT with a stale expected hash -> 409 expected_mismatch', 409 === $st && 'expected_mismatch' === $d['data']['reason'], array( $st, $d ) );
	list( $st, $d ) = call( 'PUT', "/schema-overrides/$post", array( 'issue_key' => 'invalid_schema_type', 'ops' => array( array( 'op' => 'jsonld.set_type', 'node_id' => $url . '#webpage', 'from' => array( 'AboutPage' ), 'to' => 'WebPage' ) ), 'expected_entry_hash' => '' ) );
	check( 'second issue stored next to the first', 200 === $st );
	list( $st, $d ) = call( 'GET', "/schema-overrides/$post" );
	check( 'GET lists both issues with hashes', 200 === $st && isset( $d['entries']->article_schema, $d['entries']->invalid_schema_type ) && $d['entry_hashes']->article_schema === $h1, $d );
	check( 'snapshots kept (2 writes)', 2 === $d['snapshots'], $d['snapshots'] );

	foreach ( array(
		'script in a value' => array( array( 'op' => 'schema_evidence.update', 'entity' => 'article', 'node_id' => $url, 'fields' => array( 'headline' => "a\x01b" ) ) ),
		'unknown field' => array( array( 'op' => 'schema_evidence.update', 'entity' => 'article', 'node_id' => $url, 'fields' => array( 'aggregateRating' => 'x' ) ) ),
		'person entity on the post route' => array( array( 'op' => 'schema_evidence.update', 'entity' => 'person', 'node_id' => $url, 'fields' => array( 'name' => 'x' ) ) ),
		'javascript: url' => array( array( 'op' => 'jsonld.remove_node', 'node_id' => 'javascript:alert(1)', 'types' => array( 'Product' ) ) ),
		'lowercase type' => array( array( 'op' => 'jsonld.set_type', 'node_id' => $url, 'from' => array( 'X' ), 'to' => 'webPage' ) ),
	) as $label => $bad ) {
		list( $st ) = call( 'PUT', "/schema-overrides/$post", array( 'issue_key' => 'x', 'ops' => $bad, 'expected_entry_hash' => '' ) );
		check( "refused: $label (400)", 400 === $st, $st );
	}

	// rollback one issue: wrong hash refused, right hash removes only that entry
	list( $st, $d ) = call( 'DELETE', "/schema-overrides/$post/article_schema", array( 'expected_entry_hash' => str_repeat( 'a', 64 ) ) );
	check( 'DELETE with a wrong entry hash -> 409', 409 === $st, $st );
	list( $st, $d ) = call( 'DELETE', "/schema-overrides/$post/article_schema", array( 'expected_entry_hash' => $h1 ) );
	check( 'DELETE one issue 200', 200 === $st, $d );
	$left = Schema_Overrides::post_entries( $post );
	check( 'only that issue removed', ! isset( $left['article_schema'] ) && isset( $left['invalid_schema_type'] ), array_keys( $left ) );
	list( $st, $d ) = call( 'DELETE', "/schema-overrides/$post/article_schema", array( 'expected_entry_hash' => $h1 ) );
	check( 'DELETE again = alreadyApplied', 200 === $st && true === $d['operation']['alreadyApplied'], $d );

	// ── merge logic (what the Rank Math / Yoast filters do) ────────────────────────────────
	$graph = array(
		array( '@type' => 'WebPage', '@id' => $url . '#webpage', 'name' => 'x' ),
		array( '@type' => 'BlogPosting', '@id' => $url . '#richSnippet', 'headline' => 'x', 'author' => array( '@id' => home_url( '/author/jane/' ) ) ),
		array( '@type' => 'Person', '@id' => home_url( '/author/jane/' ), 'name' => 'Jane Smith' ),
		array( '@type' => 'Product', '@id' => $url . '#product' ),
		array( '@type' => 'Organization', '@id' => home_url( '/#org' ) ),
	);
	$ops = array(
		'a#0' => array( 'op' => 'jsonld.set_type', 'node_id' => $url . '#webpage', 'from' => array( 'WebPage' ), 'to' => 'AboutPage' ),
		'b#0' => array( 'op' => 'jsonld.remove_node', 'node_id' => $url . '#product', 'types' => array( 'Product' ) ),
		'b#1' => array( 'op' => 'jsonld.remove_node', 'node_id' => home_url( '/author/jane/' ), 'types' => array( 'Person' ) ),
		'c#0' => array( 'op' => 'schema_evidence.update', 'entity' => 'article', 'node_id' => $url . '#nope', 'match' => 'article_type', 'create' => false, 'fields' => array( 'datePublished' => '2026-01-01T00:00:00+00:00' ) ),
	);
	$persons = array( 'person#1' => array( 'node_id' => home_url( '/author/jane/' ), 'create' => false, 'fields' => array( 'jobTitle' => 'SEO Lead' ) ) );
	$list = Schema_Overrides::apply( $graph, $ops, $persons );
	$ids  = array_map( function ( $n ) { return $n['@id']; }, array_values( $list ) );
	check( 'list graph: type changed', 'AboutPage' === $list[0]['@type'] );
	check( 'list graph: unreferenced Product removed', ! in_array( $url . '#product', $ids, true ) );
	check( 'list graph: referenced Person NOT removed', in_array( home_url( '/author/jane/' ), $ids, true ) );
	check( 'list graph: Article found by type, field added', '2026-01-01T00:00:00+00:00' === $list[1]['datePublished'] && 'x' === $list[1]['headline'] );
	check( 'list graph: Person field merged', 'SEO Lead' === $list[2]['jobTitle'] && 'Jane Smith' === $list[2]['name'] );
	$keyed = Schema_Overrides::apply( array( 'WebPage' => $graph[0], 'richSnippet' => $graph[1] ), array( 'c#0' => array( 'op' => 'schema_evidence.update', 'entity' => 'article', 'node_id' => $url . '#article', 'match' => 'id', 'create' => true, 'fields' => array( 'headline' => 'New' ) ) ), array() );
	$new = array_values( array_filter( array_keys( $keyed ), function ( $k ) { return 0 === strpos( $k, 'odito_' ); } ) );
	check( 'keyed (Rank Math) graph: created node appended under an odito_ key, keys kept', 1 === count( $new ) && isset( $keyed['WebPage'], $keyed['richSnippet'] ) && 'Article' === $keyed[ $new[0] ]['@type'], array_keys( $keyed ) );

	// ── person overrides ───────────────────────────────────────────────────────────────────
	$pid = \Odito\SeoBridge\Page_Facts::person_id( $author );
	list( $st, $d ) = call( 'PUT', "/person-overrides/$post/$author", array( 'node_id' => $pid['value'], 'create' => true, 'set' => array( 'name' => 'Jane Smith', 'jobTitle' => 'SEO Lead' ), 'expected' => array() ) );
	check( 'PUT person 200', 200 === $st, $d );
	check( 'hashed Person @id stored once (D3)', get_user_meta( $author, 'odito_person_id', true ) === $pid['value'] );
	$jt = $d['field_hashes']['jobTitle'];
	list( $st, $d ) = call( 'PUT', "/person-overrides/$post/$author", array( 'node_id' => $pid['value'], 'set' => array( 'jobTitle' => 'CEO' ), 'expected' => array( 'jobTitle' => '' ) ) );
	check( 'person field changed elsewhere -> 409', 409 === $st, $st );
	list( $st, $d ) = call( 'PUT', "/person-overrides/$post/$author", array( 'node_id' => home_url( '/other/' ), 'set' => array( 'url' => home_url( '/x/' ) ), 'expected' => array() ) );
	check( 'different Person @id -> 409 target_changed', 409 === $st && 'target_changed' === $d['data']['reason'], $d );
	list( $st, $d ) = call( 'PUT', "/person-overrides/$post/$author", array( 'node_id' => $pid['value'], 'unset' => array( 'jobTitle' ), 'expected' => array( 'jobTitle' => $jt ) ) );
	check( 'unset one field (ledger said: last reference)', 200 === $st && ! isset( $d['doc']['fields']['jobTitle'] ) && 'Jane Smith' === $d['doc']['fields']['name'], $d );
	check( 'create stays set after a write that sends create=false (Odito-created Person keeps existing)', ! empty( $d['doc']['create'] ), $d['doc'] );
	list( $st ) = call( 'PUT', "/person-overrides/$post/$admin", array( 'node_id' => $pid['value'], 'set' => array( 'name' => 'X' ), 'expected' => array() ) );
	check( 'a user who is not an author of the post -> 404', 404 === $st, $st );
	wp_set_current_user( $editor );
	list( $st ) = call( 'PUT', "/person-overrides/$post/$author", array( 'node_id' => $pid['value'], 'set' => array( 'name' => 'Y' ), 'expected' => array() ) );
	check( 'an editor cannot change an author profile -> 403', 403 === $st, $st );
	wp_set_current_user( $admin );

	// ── headings: gutenberg ────────────────────────────────────────────────────────────────
	$g = "<!-- wp:heading {\"level\":1} -->\n<h1 class=\"wp-block-heading\">Big title</h1>\n<!-- /wp:heading -->\n\n<!-- wp:heading {\"level\":3,\"className\":\"is-style-x\"} -->\n<h3 class=\"wp-block-heading is-style-x\" id=\"why\">Why it matters</h3>\n<!-- /wp:heading -->\n\n<!-- wp:group -->\n<div class=\"wp-block-group\"><!-- wp:heading {\"level\":4} -->\n<h4 class=\"wp-block-heading\">Nested</h4>\n<!-- /wp:heading --></div>\n<!-- /wp:group -->";
	$gp = wp_insert_post( array( 'post_title' => 'Odito E2E gutenberg', 'post_status' => 'publish', 'post_author' => $author, 'post_content' => $g ) );
	$made_posts[] = $gp;
	$g_db   = get_post( $gp )->post_content;
	$before = Heading_Ops::content_hash( $g_db );
	$mod_before = get_post( $gp )->post_modified_gmt;
	$gops = array(
		array( 'locator' => array( 'block_path' => array( 0 ) ), 'text' => 'Big title', 'from' => 1, 'to' => 2 ),
		array( 'locator' => array( 'block_path' => array( 2 ) ), 'text' => 'Why it matters', 'from' => 3, 'to' => 2 ),
		array( 'locator' => array( 'block_path' => array( 4, 0 ) ), 'text' => 'Nested', 'from' => 4, 'to' => 3 ),
	);
	list( $st, $d ) = call( 'PUT', "/content-headings/$gp", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => $gops, 'expected_content_hash' => $before ) );
	check( 'gutenberg retag 200', 200 === $st, $d );
	$after = get_post( $gp )->post_content;
	check( 'revision saved with the old content', $d['revision_id'] > 0 && get_post( $d['revision_id'] )->post_content === $g_db, $d['revision_id'] );
	check( 'H1 -> H2: level attr removed (default) and tag changed', false !== strpos( $after, "<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Big title</h2>" ), $after );
	check( 'H3 -> H2: class + anchor kept', false !== strpos( $after, '<!-- wp:heading {"className":"is-style-x"} -->' ) && false !== strpos( $after, '<h2 class="wp-block-heading is-style-x" id="why">Why it matters</h2>' ), $after );
	check( 'nested H4 -> H3', false !== strpos( $after, '<!-- wp:heading {"level":3} -->' ) && false !== strpos( $after, '<h3 class="wp-block-heading">Nested</h3>' ) );
	check( 'post_modified unchanged', get_post( $gp )->post_modified_gmt === $mod_before );
	list( $st, $d2 ) = call( 'PUT', "/content-headings/$gp", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => $gops, 'expected_content_hash' => $before ) );
	check( 'stale content hash -> 409 expected_mismatch', 409 === $st && 'expected_mismatch' === $d2['data']['reason'], $d2 );
	// exact undo while nothing else changed: the revision comes back byte for byte
	list( $st, $dr ) = call( 'POST', "/content-headings/$gp/restore", array( 'revision_id' => $d['revision_id'], 'expected_content_hash' => str_repeat( 'b', 64 ) ) );
	check( 'restore with a wrong content hash -> 409', 409 === $st, $st );
	list( $st, $dr ) = call( 'POST', "/content-headings/$gp/restore", array( 'revision_id' => $d['revision_id'], 'expected_content_hash' => $d['after_hash'] ) );
	check( 'restore revision puts the exact original back', 200 === $st && get_post( $gp )->post_content === $g_db, $dr );
	list( $st, $d ) = call( 'PUT', "/content-headings/$gp", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => $gops, 'expected_content_hash' => $before ) );
	check( 're-apply after restore', 200 === $st, $d );
	$inverse = array_map( function ( $o ) { return array( 'locator' => $o['locator'], 'text' => $o['text'], 'from' => $o['to'], 'to' => $o['from'] ); }, $gops );
	list( $st, $d3 ) = call( 'PUT', "/content-headings/$gp", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => $inverse, 'expected_content_hash' => $d['after_hash'] ) );
	check( 'rollback by inverse ops restores the exact original content', 200 === $st && get_post( $gp )->post_content === $g_db, $d3 );
	list( $st, $d4 ) = call( 'PUT', "/content-headings/$gp", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'x', 'ops' => array( array( 'locator' => array( 'block_path' => array( 2 ) ), 'text' => 'Changed text', 'from' => 3, 'to' => 2 ) ), 'expected_content_hash' => $before ) );
	check( 'heading text differs -> 409 target_changed, nothing written', 409 === $st && 'target_changed' === $d4['data']['reason'] && get_post( $gp )->post_content === $g_db, $d4 );

	// ── headings: classic ──────────────────────────────────────────────────────────────────
	$c  = "<p>Intro</p>\n<h2>Section</h2>\n<p>a</p>\n<h4 class=\"x\">Detail</h4>\n<p>b</p>";
	$cp = wp_insert_post( array( 'post_title' => 'Odito E2E classic', 'post_status' => 'publish', 'post_author' => $author, 'post_content' => $c ) );
	$made_posts[] = $cp;
	$c_db = get_post( $cp )->post_content;
	$tag  = '<h4 class="x">Detail</h4>';
	list( $st, $d ) = call( 'PUT', "/content-headings/$cp", array( 'adapter' => 'classic_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => array( array( 'locator' => array( 'offset' => strpos( $c_db, $tag ), 'tag_html' => $tag ), 'text' => 'Detail', 'from' => 4, 'to' => 3 ) ), 'expected_content_hash' => Heading_Ops::content_hash( $c_db ) ) );
	check( 'classic exact-match retag', 200 === $st && get_post( $cp )->post_content === str_replace( $tag, '<h3 class="x">Detail</h3>', $c_db ), $d );

	// ── headings: divi (shortcode content; the Divi theme itself is not installed in staging) ──
	$dv = '[et_pb_section][et_pb_row][et_pb_column type="4_4"][et_pb_heading title="Our %22best%22 work" title_level="h3"][/et_pb_heading][et_pb_text]<h4>Details</h4><p>x</p>[/et_pb_text][et_pb_heading title="Twice" title_level="h3"][/et_pb_heading][et_pb_heading title="Twice" title_level="h3"][/et_pb_heading][/et_pb_column][/et_pb_row][/et_pb_section]';
	$dp = wp_insert_post( array( 'post_title' => 'Odito E2E divi', 'post_status' => 'publish', 'post_author' => $author, 'post_content' => $dv ) );
	$made_posts[] = $dp;
	$d_db = get_post( $dp )->post_content;
	list( $st, $d ) = call( 'PUT', "/content-headings/$dp", array( 'adapter' => 'divi_heading', 'issue_key' => 'heading_hierarchy_skipped', 'ops' => array( array( 'text' => 'Our "best" work', 'from' => 3, 'to' => 2 ), array( 'text' => 'Details', 'from' => 4, 'to' => 3 ) ), 'expected_content_hash' => Heading_Ops::content_hash( $d_db ) ) );
	$d_after = get_post( $dp )->post_content;
	check( 'divi: heading module title_level + literal text-module heading changed', 200 === $st && false !== strpos( $d_after, 'title="Our %22best%22 work" title_level="h2"' ) && false !== strpos( $d_after, '<h3>Details</h3>' ), array( $st, $d ) );
	list( $st, $d ) = call( 'PUT', "/content-headings/$dp", array( 'adapter' => 'divi_heading', 'issue_key' => 'x', 'ops' => array( array( 'text' => 'Twice', 'from' => 3, 'to' => 2 ) ), 'expected_content_hash' => Heading_Ops::content_hash( $d_after ) ) );
	check( 'divi: a heading found twice is refused (409), nothing written', 409 === $st && get_post( $dp )->post_content === $d_after, $d );

	// ── purge + page-facts hash ────────────────────────────────────────────────────────────
	list( $st, $d ) = call( 'POST', "/purge-cache/$gp" );
	check( 'POST purge-cache 200', 200 === $st && in_array( 'object_cache', $d['purged'], true ), $d );
	list( $st, $d ) = call( 'GET', "/page-facts/$gp" );
	check( 'page-facts content_hash matches the stored content', 200 === $st && Heading_Ops::content_hash( get_post( $gp )->post_content ) === $d['page']['content_hash'], $st );
	// ── author profile + author box (1.10.0) ─────────────────────────────────────────────────
	$term = wp_insert_term( 'Technical SEO E2E ' . wp_generate_password( 4, false ), 'category' );
	$made_terms[] = $term['term_id'];
	$pp = wp_insert_post( array( 'post_title' => 'Odito E2E profile', 'post_status' => 'publish', 'post_author' => $author, 'post_content' => '<p>x</p>', 'post_category' => array( $term['term_id'] ) ) );
	$made_posts[] = $pp;
	list( $st, $d ) = call( 'GET', "/author-profile/$pp" );
	$a0 = $d['authors'][0] ?? array();
	check( 'GET author-profile: the post author, editable, with a profile hash and the post category as a topic example', 200 === $st && $author === $a0['user_id'] && true === $a0['editable'] && 64 === strlen( $a0['profile_hash'] ) && in_array( get_term( $term['term_id'] )->name, $d['categories'], true ), $d );
	$hash0 = $a0['profile_hash'];
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'display_name' => 'x' ), 'expected_hash' => $hash0 ) );
	check( 'a one-letter name -> 400 on display_name, nothing saved', 400 === $st && 'display_name' === $d['data']['field'] && 'Jane Smith' === get_userdata( $author )->display_name, $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'same_as' => array( 'javascript:alert(1)' ) ), 'expected_hash' => $hash0 ) );
	check( 'a javascript: profile link -> 400 on same_as', 400 === $st && 'same_as' === $d['data']['field'], $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'twitter' => 'x' ), 'expected_hash' => $hash0 ) );
	check( 'an unknown field -> 400', 400 === $st, $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'job_title' => 'SEO Lead' ), 'expected_hash' => str_repeat( 'a', 64 ) ) );
	check( 'a stale form hash -> 409 profile_changed, nothing saved', 409 === $st && 'profile_changed' === $d['data']['reason'] && '' === (string) get_user_meta( $author, 'odito_job_title', true ), $d );
	$profile = array(
		'display_name'   => 'Jane Q. Smith',
		'bio'            => 'Jane leads technical SEO audits for clinics and agencies.',
		'job_title'      => 'SEO Lead',
		'knows_about'    => array( 'Technical SEO', 'technical seo', 'Schema markup' ),
		'same_as'        => array( 'https://www.linkedin.com/in/jane-e2e' ),
		'works_for_site' => true,
	);
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => $profile, 'expected_hash' => $hash0 ) );
	check( 'PUT profile 200: every field saved, topics de-duplicated (first spelling kept)', 200 === $st && 6 === count( $d['changed'] ) && 'Jane Q. Smith' === get_userdata( $author )->display_name && array( 'Technical SEO', 'Schema markup' ) === $d['values']['knows_about'] && '1' === get_user_meta( $author, 'odito_works_for_site', true ), $d );
	check( 'the values before the save are kept', 'Jane Smith' === ( get_user_meta( $author, '_odito_author_profile_history', true )[0]['before']['display_name'] ?? null ) );
	$hash1 = $d['profile_hash'];
	list( $st, $d ) = call( 'GET', "/page-facts/$pp" );
	$fa = $d['authors'][0] ?? array();
	check( 'page facts read the saved profile', 200 === $st && 'SEO Lead' === $fa['job_title'] && array( 'https://www.linkedin.com/in/jane-e2e' ) === $fa['same_as'] && true === $fa['works_for_site'] && false === $fa['odito_author_box'], $fa );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => $profile, 'expected_hash' => $hash1 ) );
	check( 'the same save again changes nothing and adds no history entry', 200 === $st && array() === $d['changed'] && 1 === count( get_user_meta( $author, '_odito_author_profile_history', true ) ), $d );
	// photo: an image attachment is accepted, any other attachment is not
	$upload = wp_upload_bits( 'odito-e2e-author-' . wp_generate_password( 6, false ) . '.png', null, file_get_contents( ABSPATH . 'wp-admin/images/w-logo-blue.png' ) );
	$img    = wp_insert_attachment( array( 'post_mime_type' => 'image/png', 'post_title' => 'Odito E2E photo', 'post_status' => 'inherit' ), $upload['file'] );
	$made_attachments[] = $img;
	$txt_up = wp_upload_bits( 'odito-e2e-' . wp_generate_password( 6, false ) . '.txt', null, 'not an image' );
	$txt    = wp_insert_attachment( array( 'post_mime_type' => 'text/plain', 'post_title' => 'Odito E2E text', 'post_status' => 'inherit' ), $txt_up['file'] );
	$made_attachments[] = $txt;
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'avatar_id' => $txt ), 'expected_hash' => $hash1 ) );
	check( 'a non-image attachment as the photo -> 400', 400 === $st && 'avatar_id' === $d['data']['field'], $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'avatar_id' => $img ), 'expected_hash' => $hash1 ) );
	check( 'an image attachment becomes the Odito photo', 200 === $st && $img === (int) get_user_meta( $author, 'odito_avatar_id', true ) && 'odito' === $d['photo']['source'], $d );
	// author box
	list( $st, $d ) = call( 'PUT', "/author-box/$pp/$author", array( 'enabled' => 'maybe' ) );
	check( 'author box: enabled must be a boolean (400)', 400 === $st, $st );
	list( $st, $d ) = call( 'PUT', "/author-box/$pp/$author", array( 'enabled' => true ) );
	check( 'author box turned on', 200 === $st && true === $d['author_box'] && true === $d['changed'] && '1' === get_user_meta( $author, 'odito_author_box', true ), $d );
	$box = Author_Profile::box_html( $author );
	check( 'author box markup: the audit\'s class names, photo alt = name, bio, archive link, no heading tag',
		false !== strpos( $box, 'class="odito-author-box"' ) && false !== strpos( $box, 'class="odito-author-box__name"' ) && false !== strpos( $box, 'alt="Jane Q. Smith"' )
		&& false !== strpos( $box, 'Jane leads technical SEO audits' ) && false !== strpos( $box, 'rel="author"' ) && ! preg_match( '/<h[1-6]/i', $box ), $box );
	list( $st, $d ) = call( 'GET', "/page-facts/$pp" );
	check( 'page facts report the author box as on', true === ( $d['authors'][0]['odito_author_box'] ?? null ) );
	list( $st, $d ) = call( 'PUT', "/author-box/$pp/$author", array( 'enabled' => false ) );
	check( 'author box turned off (meta removed)', 200 === $st && false === $d['author_box'] && '' === get_user_meta( $author, 'odito_author_box', true ), $d );
	$nobio = wp_insert_user( array( 'user_login' => 'odito_e2e_nobio_' . wp_generate_password( 6, false ), 'user_pass' => wp_generate_password( 24 ), 'user_email' => 'odito-e2e-d' . wp_generate_password( 6, false ) . '@example.test', 'role' => 'author', 'display_name' => 'Sam Lee' ) );
	$made_users[] = $nobio;
	$np = wp_insert_post( array( 'post_title' => 'Odito E2E no bio', 'post_status' => 'publish', 'post_author' => $nobio, 'post_content' => '<p>x</p>' ) );
	$made_posts[] = $np;
	list( $st, $d ) = call( 'PUT', "/author-box/$np/$nobio", array( 'enabled' => true ) );
	check( 'author box for an author with no bio -> 400, stays off', 400 === $st && '' === get_user_meta( $nobio, 'odito_author_box', true ), $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$np/$author", array( 'fields' => array( 'job_title' => 'x' ), 'expected_hash' => '' ) );
	check( 'a user who is not an author of the post -> 404', 404 === $st, $st );
	// an editor may edit the post but not another user's profile
	wp_set_current_user( $editor );
	list( $st, $d ) = call( 'GET', "/author-profile/$pp" );
	check( 'editor: the author is listed as not editable, no profile values', 200 === $st && false === $d['authors'][0]['editable'] && ! isset( $d['authors'][0]['values'] ), $d );
	list( $st, $d ) = call( 'PUT', "/author-profile/$pp/$author", array( 'fields' => array( 'job_title' => 'Hacked' ), 'expected_hash' => '' ) );
	check( 'editor: PUT another user\'s profile -> 403, nothing saved', 403 === $st && 'SEO Lead' === get_user_meta( $author, 'odito_job_title', true ), $st );
	list( $st, $d ) = call( 'PUT', "/author-box/$pp/$author", array( 'enabled' => true ) );
	check( 'editor: author box for another user -> 403', 403 === $st, $st );
	wp_set_current_user( $admin );

	list( $st, $d ) = call( 'GET', '/status' );
	check( 'status advertises author_schema_fix and author_profile', ! empty( $d['supports']['author_schema_fix'] ) && ! empty( $d['supports']['author_profile'] ) );
} catch ( \Throwable $e ) {
	check( 'no exception', false, get_class( $e ) . ': ' . $e->getMessage() . ' @' . $e->getLine() );
} finally {
	foreach ( $made_attachments as $id ) {
		wp_delete_attachment( $id, true );
	}
	foreach ( $made_terms as $tid ) {
		wp_delete_term( $tid, 'category' );
	}
	foreach ( $made_posts as $id ) {
		foreach ( wp_get_post_revisions( $id ) as $rev ) {
			wp_delete_post_revision( $rev->ID );
		}
		wp_delete_post( $id, true );
	}
	require_once ABSPATH . 'wp-admin/includes/user.php';
	foreach ( $made_users as $uid ) {
		if ( $uid && ! is_wp_error( $uid ) ) {
			wp_delete_user( $uid );
		}
	}
	echo "\n" . $GLOBALS['odito_checks'] . ' checks, ' . $GLOBALS['odito_failed'] . " failed\n";
	if ( $GLOBALS['odito_failed'] ) {
		exit( 1 );
	}
}
