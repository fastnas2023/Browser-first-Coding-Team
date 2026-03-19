async function main() {
  try {
    const resp = await fetch('https://api.minimaxi.com/v1/models');
    console.log('Status:', resp.status);
  } catch (e) {
    console.log('Error name:', e.name);
    console.log('Error message:', e.message);
    console.log('Error cause:', e.cause?.message || e.cause);
  }
}
main();
