const apiKey = process.env.MINIMAX_API_KEY;
const groupId = process.env.MINIMAX_GROUP_ID;
const checkUrl = 'https://api.minimaxi.com/v1/models';

async function main() {
  console.log('Fetching...');
  try {
    const resp = await fetch(checkUrl, {
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
        "X-MINIMAX-GROUP-ID": groupId,
        "X-Group-Id": groupId
      }
    });
    console.log('Status:', resp.status);
    const text = await resp.text();
    console.log('Response:', text.substring(0, 100));
  } catch (e) {
    console.log('Error:', e.message);
  }
}
main();
