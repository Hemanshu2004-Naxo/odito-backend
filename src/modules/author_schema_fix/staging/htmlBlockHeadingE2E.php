<?php
/**
 * STAGING-ONLY check of Bridge 1.13.0 heading_html_block: a heading typed inside a Custom HTML block (core/html), the way
 * naxonify.com builds /team (one Custom HTML block holding the whole page, ".nx-hero h1" styled by tag). In-process through
 * rest_do_request against the disposable local WordPress. Never run it against a production site.
 *
 *   .tools/php/php.exe .tools/wp-cli.phar --path=.tools/wordpress eval-file odito_backend/src/modules/author_schema_fix/staging/htmlBlockHeadingE2E.php
 *
 * Creates its own admin and page and deletes them (with revisions) at the end.
 */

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

$admin = 0;
$page  = 0;
try {
	check( 'bridge 1.13.0 loaded', version_compare( ODITO_SEO_BRIDGE_VERSION, '1.13.0', '>=' ), ODITO_SEO_BRIDGE_VERSION );
	$admin = wp_insert_user( array( 'user_login' => 'odito_e2e_html_' . wp_generate_password( 6, false ), 'user_pass' => wp_generate_password( 24 ), 'user_email' => 'odito-e2e-h' . wp_generate_password( 6, false ) . '@example.test', 'role' => 'administrator' ) );
	wp_set_current_user( $admin );

	$html_block = "<!-- wp:html -->\n<style>.nx-hero h1{color:#fff;font-size:40px}</style>\n<section class=\"nx-hero\"><h1>Meet our team</h1><p>Intro</p></section>\n<h2>People who care about the work.</h2>\n<h3>Repeated</h3><p>a</p><h3>Repeated</h3>\n<h2>Let&#8217;s talk about your next move.</h2>\n<!-- /wp:html -->";
	$paragraph  = "<!-- wp:paragraph -->\n<p>After the block, untouched.</p>\n<!-- /wp:paragraph -->";
	$content    = $html_block . "\n\n" . $paragraph;
	$page       = wp_insert_post( array( 'post_type' => 'page', 'post_status' => 'publish', 'post_title' => 'Team HTML E2E', 'post_content' => $content, 'post_author' => $admin ), true );
	check( 'page created', ! is_wp_error( $page ) && $page > 0 );
	$modified_before = get_post( $page )->post_modified;

	echo "A. page facts\n";
	list( $st, $facts ) = call( 'GET', "/page-facts/$page" );
	$headings = isset( $facts['content']['headings'] ) ? $facts['content']['headings'] : array();
	$h1       = null;
	foreach ( $headings as $h ) {
		if ( 'Meet our team' === $h['text'] ) {
			$h1 = $h;
		}
	}
	check( 'page facts: 200 and the adapter gutenberg_html_heading is offered', 200 === $st && in_array( 'gutenberg_html_heading', (array) $facts['environment']['adapters'], true ), array( $st, $facts['environment']['adapters'] ?? null ) );
	check( 'the H1 inside the Custom HTML block: source html_in_block, core/html, exact tag, unique', $h1 && 'html_in_block' === $h1['source'] && 'core/html' === $h1['block_name'] && '<h1>Meet our team</h1>' === $h1['tag_html'] && 1 === $h1['occurrences'] && array( 0 ) === $h1['block_path'], $h1 );
	$rep = array_values( array_filter( $headings, function ( $h ) { return 'Repeated' === $h['text']; } ) );
	check( 'a repeated heading is reported with occurrences 2', 2 === count( $rep ) && 2 === $rep[0]['occurrences'], $rep );
	$before = $facts['page']['content_hash'];

	echo "B. guards: nothing is written\n";
	$op = function ( $text, $tag, $from, $to ) {
		return array( 'locator' => array( 'block_path' => array( 0 ), 'tag_html' => $tag ), 'text' => $text, 'from' => $from, 'to' => $to );
	};
	list( $st ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( $op( 'Repeated', '<h3>Repeated</h3>', 3, 2 ) ), 'expected_content_hash' => $before ) );
	check( 'a markup that appears twice in the block -> 409', 409 === $st, $st );
	list( $st ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( $op( 'Other text', '<h1>Meet our team</h1>', 1, 2 ) ), 'expected_content_hash' => $before ) );
	check( 'a different text than reviewed -> 409', 409 === $st, $st );
	list( $st ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( array( 'locator' => array( 'block_path' => array( 1 ), 'tag_html' => '<h1>Meet our team</h1>' ), 'text' => 'Meet our team', 'from' => 1, 'to' => 2 ) ), 'expected_content_hash' => $before ) );
	check( 'the paragraph block (not Custom HTML) -> 409', 409 === $st, $st );
	check( 'nothing was written by the refused requests', get_post( $page )->post_content === $content );

	echo "C. the write\n";
	list( $st, $d ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( $op( 'Meet our team', '<h1>Meet our team</h1>', 1, 2 ) ), 'expected_content_hash' => $before ) );
	$after = get_post( $page )->post_content;
	check( 'PUT -> 200 with a revision (the undo point)', 200 === $st && ! empty( $d['revision_id'] ), array( $st, $d ) );
	check( 'only that tag changed: <h2>Meet our team</h2>, every other byte the same', str_replace( '<h2>Meet our team</h2>', '<h1>Meet our team</h1>', $after ) === $content && false !== strpos( $after, '<h2>Meet our team</h2>' ), $after );
	check( 'the publish/modified date did not move', get_post( $page )->post_modified === $modified_before );
	$rendered = apply_filters( 'the_content', $after );
	check( 'the page renders the heading as H2 and has no H1 in the content', false !== strpos( $rendered, '<h2>Meet our team</h2>' ) && false === stripos( $rendered, '<h1' ) );
	list( $st, $facts2 ) = call( 'GET', "/page-facts/$page" );
	$now = array_values( array_filter( $facts2['content']['headings'], function ( $h ) { return 'Meet our team' === $h['text']; } ) );
	check( 'page facts read it back as H2 in the same block (what Odito\'s check after the write reads)', 1 === count( $now ) && 2 === $now[0]['level'] && array( 0 ) === $now[0]['block_path'], $now );

	echo "D. undo\n";
	list( $st, $u ) = call( 'POST', "/content-headings/$page/restore", array( 'revision_id' => $d['revision_id'], 'expected_content_hash' => $d['after_hash'] ) );
	check( 'restore from the saved revision -> 200, the content is exactly as before', 200 === $st && get_post( $page )->post_content === $content, array( $st, $u ) );
	list( $st ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( $op( 'Meet our team', '<h1>Meet our team</h1>', 1, 2 ) ), 'expected_content_hash' => $before ) );
	$h2 = get_post( $page )->post_content;
	list( $st, $inv ) = call( 'PUT', "/content-headings/$page", array( 'adapter' => 'gutenberg_heading', 'issue_key' => 'multiple_h1_tags', 'ops' => array( $op( 'Meet our team', '<h2>Meet our team</h2>', 2, 1 ) ), 'expected_content_hash' => Odito\SeoBridge\Heading_Ops::content_hash( $h2 ) ) );
	check( 'the inverse op (rollback after a later edit) puts H1 back', 200 === $st && get_post( $page )->post_content === $content, array( $st, $inv ) );
} catch ( \Throwable $e ) {
	check( 'no exception', false, $e->getMessage() . ' @ ' . $e->getFile() . ':' . $e->getLine() );
} finally {
	if ( $page && ! is_wp_error( $page ) ) {
		foreach ( wp_get_post_revisions( $page ) as $rev ) {
			wp_delete_post_revision( $rev->ID );
		}
		wp_delete_post( $page, true );
	}
	if ( $admin ) {
		require_once ABSPATH . 'wp-admin/includes/user.php';
		wp_delete_user( $admin );
	}
	echo "\n" . ( $GLOBALS['odito_checks'] - $GLOBALS['odito_failed'] ) . ' passed, ' . $GLOBALS['odito_failed'] . " failed\n";
}
