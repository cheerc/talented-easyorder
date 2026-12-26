const [shards, ...extra] = process.argv.slice(2);
if (extra.length === 0 && shards === 'success') {
  console.log('All browser suites passed.');
} else {
  console.error('Browser gate failed: required suites were incomplete or unsuccessful.');
  process.exitCode = 1;
}
