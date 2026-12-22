<?php

declare(strict_types=1);

require __DIR__.'/publishSpecialistCatalog.php';

function checkEditorial(bool $condition, string $case): void
{
    if (! $condition) {
        throw new RuntimeException('catalog_editorial_regression: '.$case);
    }
}

$expected = [
    'en' => ['description' => 'English', 'requirements' => ['First', 'Second']],
    'hu' => ['description' => 'Magyar', 'requirements' => ['Első', 'Második']],
    'de' => ['description' => 'Deutsch', 'requirements' => ['Erste', 'Zweite']],
];
// MySQL JSON storage changes locale and nested object key order.
$stored = [];
foreach (['de', 'en', 'hu'] as $locale) {
    $stored[$locale] = ['requirements' => $expected[$locale]['requirements'], 'description' => $expected[$locale]['description']];
}
checkEditorial($stored !== $expected, 'fixture must reproduce strict array inequality');
checkEditorial(catalogEditorialMatches($stored, $expected), 'object order must not cause an edit or verification failure');

$changed = $stored;
$changed['hu']['requirements'] = array_reverse($changed['hu']['requirements']);
checkEditorial(! catalogEditorialMatches($changed, $expected), 'requirement list order remains significant');
$changed = $stored;
$changed['en']['description'] = 'English ';
checkEditorial(! catalogEditorialMatches($changed, $expected), 'text remains byte-exact');
$changed = $stored;
$changed['en']['requirements'] = ['First'];
checkEditorial(! catalogEditorialMatches($changed, $expected), 'missing requirements are detected');
$changed = $stored;
$changed['de']['extra'] = null;
checkEditorial(! catalogEditorialMatches($changed, $expected), 'additional object fields are detected');
checkEditorial(! catalogEditorialMatches(['value' => 1], ['value' => '1']), 'scalar types remain strict');
checkEditorial(! catalogEditorialMatches(null, []), 'null is not an empty object');

$introductions = $expected;
foreach (['en', 'hu', 'de'] as $locale) {
    $introductions[$locale]['readme'] = '# Fixture'."\n\n".$locale.' first-person introduction';
}
$prepared = catalogEditorial(['editorial' => $introductions]);
checkEditorial(catalogEditorialMatches(catalogStoredEditorial($prepared), $introductions), 'localized introductions survive publication');
checkEditorial(catalogEditorialMatches(catalogStoredEditorial(catalogEditorial(['editorial' => $expected])), $expected), 'legacy manifests without introductions keep their original shape');

echo json_encode(['objectKeyOrderIgnored' => true, 'listOrderPreserved' => true, 'scalarTypesStrict' => true,
    'textExact' => true, 'missingAndExtraFieldsRejected' => true], JSON_THROW_ON_ERROR)."\n";
