<?php
// Finishes a WordPress installation (tables, first user, settings). Runs as the hosting account; the
// settings arrive as JSON on stdin so that the password never shows up in the process list.
$a = json_decode(stream_get_contents(STDIN), true);
define('WP_INSTALLING', true);
define('WP_HTTP_BLOCK_EXTERNAL', true); // nothing here needs the network
$_SERVER['HTTP_HOST'] = $_SERVER['SERVER_NAME'] = $a['host'];
$_SERVER['REQUEST_URI'] = $_SERVER['PHP_SELF'] = $a['base'] . '/wp-admin/install.php';
$_SERVER['SERVER_PROTOCOL'] = 'HTTP/1.1';
$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
if ($a['https']) $_SERVER['HTTPS'] = 'on';
function wp_new_blog_notification() {} // it would mail the login details
require $a['dir'] . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/upgrade.php';
require_once ABSPATH . 'wp-admin/includes/misc.php';
require_once ABSPATH . 'wp-admin/includes/file.php';
if (is_blog_installed()) { fwrite(STDERR, 'The database already contains a WordPress site'); exit(3); }
$r = wp_install($a['title'], $a['user'], $a['email'], (bool) $a['public'], '', wp_slash($a['password']));
if (is_wp_error($r)) { fwrite(STDERR, $r->get_error_message()); exit(4); }
update_option('siteurl', $a['url']);
update_option('home', $a['url']);
add_filter('got_rewrite', '__return_true');
global $wp_rewrite;
$wp_rewrite->set_permalink_structure('/%postname%/');
$wp_rewrite->flush_rules(true);
if (!is_blog_installed()) { fwrite(STDERR, 'WordPress did not finish its installation'); exit(5); }
echo 'OK ', get_bloginfo('version'), "\n";
