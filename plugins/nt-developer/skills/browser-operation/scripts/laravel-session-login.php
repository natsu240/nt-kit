<?php

// コンテナの作業ディレクトリ（Laravel のルート）で `php` の標準入力として実行される。標準出力の最後の2行が Cookie 名と暗号化した Cookie の値になる。

// リクエストの URL からセッションの Cookie 名などを決めるアプリがあるので、開く URL へのリクエストとして起動する。
$url = getenv('NT_LOGIN_URL');
$_SERVER['REQUEST_URI'] = parse_url($url, PHP_URL_PATH) ?: '/';
$_SERVER['HTTP_HOST'] = parse_url($url, PHP_URL_HOST);

require getcwd() . '/vendor/autoload.php';
$app = require getcwd() . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$guard = getenv('NT_LOGIN_GUARD');
$userKey = getenv('NT_LOGIN_USER');

$provider = Illuminate\Support\Facades\Auth::guard($guard)->getProvider();
$user = ctype_digit($userKey)
    ? $provider->retrieveById($userKey)
    : $provider->retrieveByCredentials(['email' => $userKey]);
if ($user === null) {
    fwrite(STDERR, "ガード {$guard} のユーザーが見つからない: {$userKey}\n");
    exit(1);
}

$session = app('session')->driver();
$session->start();
$session->put('login_' . $guard . '_' . sha1(Illuminate\Auth\SessionGuard::class), $user->getAuthIdentifier());
$session->save();

$cookieName = config('session.cookie');
$encrypter = app('encrypter');
// EncryptCookies は serialize せずに暗号化し、復号後に Cookie 名から作った接頭辞を外す。
$cookieValue = $encrypter->encrypt(
    Illuminate\Cookie\CookieValuePrefix::create($cookieName, $encrypter->getKey()) . $session->getId(),
    false,
);

echo $cookieName, "\n", $cookieValue, "\n";
