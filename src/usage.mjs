// Rows returned to Plotline per UTC day, kept as one counter item in the lookup table.
// Its key can't collide with an email hash, which is 64 hex characters.

const usageKey = (now) => ({ emailHash: { S: `usage#${now().toISOString().slice(0, 10)}` } });
const countOf = (item) => Number(item?.rowCount?.N || 0);

// commands: { UpdateItemCommand, GetItemCommand } from the AWS SDK.
export function createUsageStore(tableName, client, commands, now = () => new Date()) {
  const add = async (rows) => {
    const response = await client.send(
      new commands.UpdateItemCommand({
        TableName: tableName,
        Key: usageKey(now),
        UpdateExpression: 'ADD rowCount :rows',
        ExpressionAttributeValues: { ':rows': { N: String(rows) } },
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return countOf(response.Attributes);
  };
  const today = async () => {
    const response = await client.send(
      new commands.GetItemCommand({ TableName: tableName, Key: usageKey(now), ConsistentRead: true }),
    );
    return countOf(response.Item);
  };
  return Object.freeze({ add, today });
}
