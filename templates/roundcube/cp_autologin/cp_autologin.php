<?php
// Control panel single sign-on: the panel's proxy sends X-CP-Webmail-Auth (base64 "address:token")
// with a short-lived token that only Dovecot accepts (and only from 127.0.0.1). No token, no login.
class cp_autologin extends rcube_plugin
{
    public $task = 'login|mail';

    function init()
    {
        $this->add_hook('startup', [$this, 'startup']);
        $this->add_hook('authenticate', [$this, 'authenticate']);
    }

    private function credentials()
    {
        $h = $_SERVER['HTTP_X_CP_WEBMAIL_AUTH'] ?? '';
        if ($h === '') return null;
        $raw = base64_decode($h, true);
        if ($raw === false || strpos($raw, ':') === false) return null;
        [$user, $pass] = explode(':', $raw, 2);
        if (!preg_match('/^[a-z0-9._+-]+@[a-z0-9.-]+$/', $user) || !preg_match('/^[A-Za-z0-9_-]{20,80}$/', $pass)) return null;
        return [$user, $pass];
    }

    function startup($args)
    {
        $rc = rcmail::get_instance();
        $c = $this->credentials();
        // Signed in as someone else than the panel asks for: start over.
        if ($c && !empty($_SESSION['user_id']) && $rc->get_user_name() !== $c[0]) {
            $rc->kill_session();
            $args['task'] = 'login';
            $args['action'] = 'login';
            return $args;
        }
        if ($c && empty($_SESSION['user_id']) && $args['task'] == 'login' && empty($_POST['_user'])) {
            $args['action'] = 'login';
        }
        return $args;
    }

    function authenticate($args)
    {
        $c = $this->credentials();
        if ($c && empty($_POST['_user'])) {
            $args['user'] = $c[0];
            $args['pass'] = $c[1];
            $args['host'] = 'localhost:143';
            $args['cookiecheck'] = false;
            $args['valid'] = true;
        }
        return $args;
    }
}
