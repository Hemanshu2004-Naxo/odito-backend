<?php
/**
 * Staging E2E for Bridge 1.8.0 GET /odito/v1/page-facts/<postId> (read-only).
 *
 * Run from the repo root (staging WordPress, SQLite, Rank Math):
 *   .tools/php/php.exe .tools/wp-cli.phar --path=.tools/wordpress eval-file odito_backend/src/modules/author_schema_fix/staging/pageFactsE2E.php
 *
 * Creates its own posts and an author, checks the response, then deletes everything it created
 * (posts, user, user meta, option). Exit code 1 on any failed check.
 */

// wp-cli eval-file runs this file inside a function: keep the counters in $GLOBALS explicitly.
$GLOBALS['odito_checks'] = 0;
$GLOBALS['odito_failed'] = 0;
function check( $label, $ok, $detail = '' ) {
	$GLOBALS['odito_checks']++;
	if ( ! $ok ) {
		$GLOBALS['odito_failed']++;
	}
	echo ( $ok ? 'PASS ' : 'FAIL ' ) . $label . ( $ok || '' === $detail ? '' : ' :: ' . $detail ) . "\n";
}

$created_posts = array();
$created_user  = 0;
$old_news      = get_option( 'odito_news_category_ids', null );

try {
	check( 'bridge 1.8.0 loaded', defined( 'ODITO_SEO_BRIDGE_VERSION' ) && version_compare( ODITO_SEO_BRIDGE_VERSION, '1.8.0', '>=' ), defined( 'ODITO_SEO_BRIDGE_VERSION' ) ? ODITO_SEO_BRIDGE_VERSION : 'not loaded' );
	check( 'Page_Facts class present', class_exists( '\\Odito\\SeoBridge\\Page_Facts' ) );

	$created_user = wp_insert_user( array(
		'user_login'   => 'odito_e2e_author_' . wp_generate_password( 6, false ),
		'user_pass'    => wp_generate_password( 24 ),
		'user_email'   => 'odito-e2e-' . wp_generate_password( 6, false ) . '@example.test',
		'display_name' => 'Jane Smith',
		'role'         => 'author',
		'description'  => 'Jane leads technical SEO audits.',
	) );
	check( 'test author created', ! is_wp_error( $created_user ), is_wp_error( $created_user ) ? $created_user->get_error_message() : '' );
	update_user_meta( $created_user, 'odito_job_title', 'SEO Lead' );
	update_user_meta( $created_user, 'odito_knows_about', wp_json_encode( array( 'Technical SEO', 'Local SEO' ) ) );
	update_user_meta( $created_user, 'odito_works_for_site', '1' );

	$cat = wp_insert_term( 'Odito E2E News ' . wp_generate_password( 4, false ), 'category' );
	$cat_id = is_wp_error( $cat ) ? 0 : (int) $cat['term_id'];
	update_option( 'odito_news_category_ids', array( $cat_id ) );

	$gutenberg = "<!-- wp:paragraph --><p>Intro</p><!-- /wp:paragraph -->\n"
		. "<!-- wp:heading {\"level\":3,\"className\":\"is-style-x\"} --><h3 class=\"wp-block-heading is-style-x\" id=\"start\">Start here</h3><!-- /wp:heading -->\n"
		. "<!-- wp:group --><div class=\"wp-block-group\"><!-- wp:heading {\"level\":4} --><h4 class=\"wp-block-heading\">Nested</h4><!-- /wp:heading --></div><!-- /wp:group -->\n"
		. "<!-- wp:heading --><h2 class=\"wp-block-heading\">Default level</h2><!-- /wp:heading -->\n"
		. "<!-- wp:html --><h5>Raw html heading</h5><!-- /wp:html -->\n"
		. "<!-- wp:block {\"ref\":123} /-->";
	$g_id = wp_insert_post( array( 'post_title' => 'Odito E2E Gutenberg', 'post_content' => $gutenberg, 'post_status' => 'publish', 'post_author' => $created_user, 'post_category' => array( $cat_id ), 'post_date' => '2026-12-09 06:10:22', 'post_date_gmt' => '2026-12-09 06:10:22' ) );
	$created_posts[] = $g_id;
	$c_id = wp_insert_post( array( 'post_title' => 'Odito E2E Classic', 'post_content' => "<p>x</p><h3 class=\"a\">Same</h3><p>y</p><h3 class=\"a\">Same</h3><h4>Other</h4>", 'post_status' => 'publish', 'post_author' => $created_user ) );
	$created_posts[] = $c_id;
	$d_id = wp_insert_post( array( 'post_title' => 'Odito E2E Divi', 'post_content' => '[et_pb_section][et_pb_row][et_pb_column type="4_4"][et_pb_text]<h2>Divi</h2>[/et_pb_text][/et_pb_column][/et_pb_row][/et_pb_section]', 'post_status' => 'publish', 'post_type' => 'page' ) );
	$created_posts[] = $d_id;

	$call = function ( $post_id, $user_id ) {
		wp_set_current_user( $user_id );
		$req = new WP_REST_Request( 'GET', '/odito/v1/page-facts/' . $post_id );
		return rest_do_request( $req );
	};

	// Permissions: subscriber (user 2 in staging) is refused, logged-out is refused.
	$r = $call( $g_id, 0 );
	check( 'logged-out caller gets 401', 401 === $r->get_status(), (string) $r->get_status() );
	$sub = get_users( array( 'role' => 'subscriber', 'number' => 1, 'fields' => 'ID' ) );
	if ( $sub ) {
		$r = $call( $g_id, (int) $sub[0] );
		check( 'subscriber gets 403', 403 === $r->get_status(), (string) $r->get_status() );
	}
	$admin = get_users( array( 'role' => 'administrator', 'number' => 1, 'fields' => 'ID' ) );
	$admin_id = (int) $admin[0];

	// Gutenberg post. Block paths index parse_blocks() output, which includes the whitespace
	// (freeform, blockName null) blocks between top-level blocks: paragraph [0], "\n" [1], heading [2] ...
	$r = $call( $g_id, $admin_id );
	$d = $r->get_data();
	check( 'gutenberg: 200', 200 === $r->get_status(), (string) $r->get_status() );
	check( 'environment: provider is rank_math', 'rank_math' === $d['environment']['seo_plugin'], $d['environment']['seo_plugin'] );
	check( 'environment: builder gutenberg + adapter', 'gutenberg' === $d['environment']['builder'] && array( 'gutenberg_heading' ) === $d['environment']['adapters'] );
	check( 'page: is_news from Odito category setting', true === $d['page']['is_news'] );
	check( 'post: date and date_gmt as stored (mismatch kept, not corrected)', '2026-12-09 06:10:22' === $d['post']['date_gmt'] && '2026-12-09 06:10:22' === $d['post']['date'] );
	check( 'post: gmt_offset present', array_key_exists( 'gmt_offset', $d['post'] ) );
	$h = $d['content']['headings'];
	check( 'gutenberg: 4 headings (3 blocks + 1 raw html)', 4 === count( $h ), (string) count( $h ) );
	check( 'gutenberg: h3 block with path [2] and className', 'block' === $h[0]['source'] && array( 2 ) === $h[0]['block_path'] && 3 === $h[0]['level'] && 'is-style-x' === $h[0]['class_name'] );
	check( 'gutenberg: nested heading path [4,0]', array( 4, 0 ) === $h[1]['block_path'] && 4 === $h[1]['level'] );
	check( 'gutenberg: heading without level attr defaults to 2', 2 === $h[2]['level'] && 'Default level' === $h[2]['text'] );
	check( 'gutenberg: raw html heading reported as html_in_block', 'html_in_block' === $h[3]['source'] && 'core/html' === $h[3]['block_name'] );
	check( 'gutenberg: synced pattern counted, not walked', 1 === $d['content']['synced_patterns'] );
	$a = $d['authors'][0];
	check( 'author: display name + Odito fields', 'Jane Smith' === $a['display_name'] && 'SEO Lead' === $a['job_title'] && array( 'Technical SEO', 'Local SEO' ) === $a['knows_about'] && true === $a['works_for_site'] );
	check( 'author: no email in response', false === strpos( wp_json_encode( $d ), '@example.test' ) );
	check( 'author: gravatar hash, d=404 URL', 'gravatar' === $a['avatar']['source'] && preg_match( '/^[a-f0-9]{32,64}$/', (string) $a['avatar']['gravatar_hash'] ) && false !== strpos( $a['avatar']['url'], 'd=404' ) );
	check( 'author: hashed person id, not stored yet, no user id in it', false === $a['person_id']['stored'] && false !== strpos( $a['person_id']['value'], '/#/schema/person/' ) && false === strpos( $a['person_id']['value'], '/' . $created_user . '/' ) );
	check( 'read-only: person id not written', '' === get_user_meta( $created_user, 'odito_person_id', true ) );

	// Classic post.
	$d = $call( $c_id, $admin_id )->get_data();
	check( 'classic: builder classic', 'classic' === $d['environment']['builder'] );
	$h = $d['content']['headings'];
	check( 'classic: 3 headings with offsets', 3 === count( $h ) && is_int( $h[0]['offset'] ) && $h[1]['offset'] > $h[0]['offset'] );
	check( 'classic: duplicate tag html counted', 2 === $h[0]['occurrences'] && 1 === $h[2]['occurrences'] );

	// Divi page.
	$d = $call( $d_id, $admin_id )->get_data();
	check( 'divi: builder divi, adapter divi_heading, no content headings here', 'divi' === $d['environment']['builder'] && array( 'divi_heading' ) === $d['environment']['adapters'] && array() === $d['content']['headings'] );
	check( 'divi page: not news', false === $d['page']['is_news'] );

	// Status advertises the capability.
	wp_set_current_user( $admin_id );
	$s = rest_do_request( new WP_REST_Request( 'GET', '/odito/v1/status' ) )->get_data();
	check( 'status: supports.page_facts', ! empty( $s['supports']['page_facts'] ) );
} finally {
	foreach ( $created_posts as $pid ) {
		if ( $pid && ! is_wp_error( $pid ) ) {
			wp_delete_post( $pid, true );
		}
	}
	if ( isset( $cat_id ) && $cat_id ) {
		wp_delete_term( $cat_id, 'category' );
	}
	if ( $created_user && ! is_wp_error( $created_user ) ) {
		require_once ABSPATH . 'wp-admin/includes/user.php';
		wp_delete_user( $created_user );
	}
	if ( null === $old_news ) {
		delete_option( 'odito_news_category_ids' );
	} else {
		update_option( 'odito_news_category_ids', $old_news );
	}
	echo "\n{$GLOBALS['odito_checks']} checks, {$GLOBALS['odito_failed']} failed\n";
	if ( $GLOBALS['odito_failed'] ) {
		exit( 1 );
	}
}
