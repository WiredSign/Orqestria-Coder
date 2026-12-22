<?php

/**
 * Publish the generated specialist packages through the existing account application services.
 * Read-only preflight is the default. No credentials or direct catalog database writes.
 * php -d memory_limit=512M scripts/publishSpecialistCatalog.php \
 *   --app-root /path/to/orqestria-account --manifest /path/to/manifest.json \
 *   --manifest-sha256 REVIEWED_HASH --owner-id 1 [--publish]
 */

declare(strict_types=1);

use App\Catalog\BundleValidator;
use App\Catalog\Publication;
use App\Licensing\Issuing;
use App\Models\CatalogVersion;
use App\Models\User;
use Illuminate\Contracts\Console\Kernel;
use Illuminate\Support\Facades\Storage;

/** Diagnostic codes are machine-readable operational output, not application UI copy. */
function catalogFail(string $code, string $context = ''): never
{
    throw new RuntimeException($code.($context !== '' ? ': '.$context : ''));
}

function catalogArgs(array $argv): array
{
    $options = ['publish' => false];
    for ($i = 1; $i < count($argv); $i++) {
        $key = $argv[$i];
        if ($key === '--publish' && ! $options['publish']) {
            $options['publish'] = true;
            continue;
        }
        if (! in_array($key, ['--app-root', '--manifest', '--manifest-sha256', '--owner-id'], true) || isset($options[substr($key, 2)])) {
            catalogFail('catalog_invalid_arguments');
        }
        $value = $argv[++$i] ?? '';
        if ($value === '' || str_starts_with($value, '--')) {
            catalogFail('catalog_invalid_arguments');
        }
        $options[substr($key, 2)] = $value;
    }
    if (! isset($options['app-root'], $options['manifest'], $options['manifest-sha256'], $options['owner-id'])
        || ! preg_match('/^[a-f0-9]{64}$/D', $options['manifest-sha256']) || ! preg_match('/^[1-9][0-9]*$/D', $options['owner-id'])) {
        catalogFail('catalog_missing_required_arguments');
    }

    return $options;
}

function catalogEditorial(array $entry): array
{
    $editorial = [];
    foreach (['en', 'hu', 'de'] as $locale) {
        $copy = $entry['editorial'][$locale] ?? null;
        if (! is_array($copy) || ! is_string($copy['description'] ?? null) || trim($copy['description']) === '' || mb_strlen($copy['description']) > 20000
            || ! is_array($copy['requirements'] ?? null) || ! array_is_list($copy['requirements']) || count($copy['requirements']) < 1) {
            catalogFail('catalog_invalid_editorial', $locale);
        }
        foreach ($copy['requirements'] as $line) {
            if (! is_string($line) || trim($line) === '' || str_contains($line, "\n") || str_contains($line, "\r")) {
                catalogFail('catalog_invalid_requirements', $locale);
            }
        }
        $requirements = implode("\n", $copy['requirements']);
        if (mb_strlen($requirements) > 20000) {
            catalogFail('catalog_editorial_too_large', $locale);
        }
        $editorial[$locale] = ['description' => $copy['description'], 'requirements' => $requirements];
        if (array_key_exists('readme', $copy)) {
            if (! is_string($copy['readme']) || trim($copy['readme']) === '' || mb_strlen($copy['readme']) > 20000) {
                catalogFail('catalog_invalid_editorial', $locale);
            }
            $editorial[$locale]['readme'] = $copy['readme'];
        }
    }

    return $editorial;
}

function catalogStoredEditorial(array $editorial): array
{
    return array_map(static fn (array $copy): array => array_replace($copy, ['requirements' => explode("\n", $copy['requirements'])]), $editorial);
}

function catalogCanonicalJsonValue(mixed $value): mixed
{
    if (! is_array($value)) {
        return $value;
    }
    // JSON object key order is not semantic; MySQL can reorder it on storage.
    // Lists retain their order, and scalar types remain subject to strict equality.
    if (! array_is_list($value)) {
        ksort($value, SORT_STRING);
    }
    foreach ($value as $key => $child) {
        $value[$key] = catalogCanonicalJsonValue($child);
    }

    return $value;
}

function catalogEditorialMatches(mixed $actual, array $expected): bool
{
    return is_array($actual) && catalogCanonicalJsonValue($actual) === catalogCanonicalJsonValue($expected);
}

function catalogBytes(array $entry): string
{
    $path = $entry['_path'];
    if (is_link($path) || ! is_file($path) || filesize($path) !== $entry['bytes']) {
        catalogFail('catalog_file_changed', $entry['slug']);
    }
    $bytes = file_get_contents($path);
    if ($bytes === false || strlen($bytes) !== $entry['bytes'] || ! hash_equals($entry['sha256'], hash('sha256', $bytes))) {
        catalogFail('catalog_hash_mismatch', $entry['slug']);
    }

    return $bytes;
}

function catalogExisting(array $entry): ?CatalogVersion
{
    $existing = CatalogVersion::query()->where('slug', $entry['slug'])->where('version', $entry['version'])->first();
    if ($existing) {
        if ($existing->kind !== $entry['kind']) {
            catalogFail('catalog_existing_metadata_conflict', $entry['slug']);
        }
        if (! hash_equals($entry['sha256'], $existing->sha256)) {
            catalogFail('catalog_existing_version_conflict', $entry['slug'].'@'.$entry['version']);
        }
        $stored = Storage::disk('local')->get($existing->storage_path);
        if (! is_string($stored) || ! hash_equals($entry['sha256'], hash('sha256', $stored))) {
            catalogFail('catalog_existing_storage_mismatch', $entry['slug']);
        }
    }

    return $existing;
}

function catalogPreflight(array $entries, User $owner): array
{
    Issuing::authorize($owner);
    $result = [];
    $validator = app(BundleValidator::class);
    foreach ($entries as $entry) {
        $bytes = catalogBytes($entry);
        $bundle = $validator->validate($bytes);
        $package = $bundle['package'];
        if ($package['id'] !== $entry['slug'] || $package['version'] !== $entry['version'] || $package['kind'] !== $entry['kind']
            || count($bundle['entities']['agents']) !== $entry['agents'] || count($bundle['entities']['skills']) !== $entry['skills']) {
            catalogFail('catalog_manifest_bundle_mismatch', $entry['slug']);
        }
        unset($bytes, $bundle);
        $existing = catalogExisting($entry);
        $result[] = ['slug' => $entry['slug'], 'version' => $entry['version'], 'sha256' => $entry['sha256'],
            'create' => $existing === null,
            'edit' => $existing === null || ! catalogEditorialMatches($existing->editorial, catalogStoredEditorial($entry['_editorial'])),
            'publish' => $existing === null || $existing->published_at === null];
    }

    return $result;
}

// Permit isolated regression tests to load the pure preflight/comparison helpers.
if (realpath($_SERVER['SCRIPT_FILENAME'] ?? '') !== __FILE__) {
    return;
}

try {
    $options = catalogArgs($argv);
    $appRoot = realpath($options['app-root']);
    $manifestPath = realpath($options['manifest']);
    if ($appRoot === false || ! is_file($appRoot.'/vendor/autoload.php') || ! is_file($appRoot.'/bootstrap/app.php')
        || $manifestPath === false || is_link($options['manifest']) || ! is_file($manifestPath)) {
        catalogFail('catalog_invalid_application_or_manifest');
    }
    $manifestBytes = file_get_contents($manifestPath);
    if ($manifestBytes === false || strlen($manifestBytes) > 2 * 1024 * 1024) {
        catalogFail('catalog_invalid_manifest_size');
    }
    $manifest = json_decode($manifestBytes, true, 64, JSON_THROW_ON_ERROR);
    if (($manifest['format'] ?? null) !== 'orqestria.specialist-catalog-manifest' || ! is_array($manifest['packages'] ?? null)
        || ! array_is_list($manifest['packages']) || count($manifest['packages']) !== 47) {
        catalogFail('catalog_expected_47_packages');
    }
    $manifestHash = hash('sha256', $manifestBytes);
    if (! hash_equals($options['manifest-sha256'], $manifestHash)) {
        catalogFail('catalog_manifest_hash_mismatch');
    }
    unset($manifestBytes);
    $entries = [];
    $seen = [];
    $teams = ['orqestria-specialists-crm', 'orqestria-specialists-discovery', 'orqestria-specialists-opensource',
        'orqestria-specialists-frontend', 'orqestria-specialists-ai', 'orqestria-specialists-recovery', 'orqestria-business-specialists'];
    $agentCount = 0;
    foreach ($manifest['packages'] as $entry) {
        if (! is_array($entry) || ! is_string($entry['slug'] ?? null) || ! is_string($entry['version'] ?? null)
            || $entry['version'] !== ($manifest['version'] ?? null) || isset($seen[$entry['slug']])
            || ! is_string($entry['file'] ?? null) || basename($entry['file']) !== $entry['file'] || str_contains($entry['file'], '\\')
            || ! str_ends_with($entry['file'], '.orqestria.json') || ! is_string($entry['sha256'] ?? null)
            || ! preg_match('/^[a-f0-9]{64}$/D', $entry['sha256']) || ! is_int($entry['bytes'] ?? null)
            || $entry['bytes'] <= 0 || $entry['bytes'] > 64 * 1024 * 1024 || ! is_int($entry['agents'] ?? null) || ! is_int($entry['skills'] ?? null)) {
            catalogFail('catalog_invalid_manifest_entry');
        }
        if (($entry['kind'] ?? null) === 'agent' && preg_match('/^orqestria-specialist-[a-z0-9]+(?:-[a-z0-9]+)*$/D', $entry['slug'])) {
            $agentCount++;
        } elseif (($entry['kind'] ?? null) !== 'team' || ! in_array($entry['slug'], $teams, true)) {
            catalogFail('catalog_unexpected_package', $entry['slug']);
        }
        $seen[$entry['slug']] = true;
        $entry['_path'] = dirname($manifestPath).'/'.$entry['file'];
        $entry['_editorial'] = catalogEditorial($entry);
        $entries[] = $entry;
    }
    if ($agentCount !== 40 || array_diff($teams, array_keys($seen))) {
        catalogFail('catalog_incomplete_package_set');
    }
    require $appRoot.'/vendor/autoload.php';
    $app = require $appRoot.'/bootstrap/app.php';
    $app->make(Kernel::class)->bootstrap();
    $owner = User::query()->find((int) $options['owner-id']);
    if (! $owner || $owner->role !== 'super_admin') {
        catalogFail('catalog_existing_super_admin_required');
    }
    // All 47 hashes, schemas, editorial fields and existing-version collisions are checked first.
    $plan = catalogPreflight($entries, $owner);
    if (! $options['publish']) {
        echo json_encode(['mode' => 'dry-run', 'manifestSha256' => $manifestHash, 'ownerId' => $owner->id,
            'packages' => $plan], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n";
        exit(0);
    }

    // Serialize this maintenance operation without touching the app cache or creating a DB lock row.
    $lock = fopen($app->storagePath('framework/specialist-catalog-publication.lock'), 'c');
    if ($lock === false || ! flock($lock, LOCK_EX | LOCK_NB)) {
        catalogFail('catalog_publication_already_running');
    }
    try {
        // A previous publisher may have completed while this invocation was validating.
        $plan = catalogPreflight($entries, $owner);
        $publication = app(Publication::class);
        $results = [];
        foreach ($entries as $entry) {
            $bytes = catalogBytes($entry);
            $version = catalogExisting($entry);
            $created = $version === null;
            if ($version === null) {
                $version = $publication->upload($bytes, $owner);
            }
            unset($bytes);
            $edited = ! catalogEditorialMatches($version->editorial, catalogStoredEditorial($entry['_editorial']));
            if ($edited) {
                $publication->edit($version, $entry['_editorial'], $owner);
            }
            $published = $version->published_at === null;
            if ($published) {
                $publication->publish($version, true, $owner);
            }
            $version->refresh();
            catalogExisting($entry);
            if ($version->published_at === null || ! catalogEditorialMatches($version->editorial, catalogStoredEditorial($entry['_editorial']))) {
                catalogFail('catalog_post_publication_verification_failed', $entry['slug']);
            }
            $results[] = ['slug' => $entry['slug'], 'version' => $entry['version'], 'sha256' => $entry['sha256'],
                'created' => $created, 'edited' => $edited, 'published' => true, 'skipped' => ! $created && ! $edited && ! $published];
        }
        echo json_encode(['mode' => 'published', 'manifestSha256' => $manifestHash, 'ownerId' => $owner->id,
            'packages' => $results], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n";
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
} catch (Throwable $error) {
    // Never dump Laravel configuration, request context, stack traces, credentials or model contents.
    $message = $error instanceof RuntimeException && str_starts_with($error->getMessage(), 'catalog_') ? $error->getMessage() : 'catalog_publication_failed';
    fwrite(STDERR, json_encode(['error' => get_class($error), 'message' => $message], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)."\n");
    exit(1);
}
