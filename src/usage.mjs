// Counters kept as items in the lookup table: rows returned to Plotline per UTC day, and sends and
// profile writes per minute and per UTC day.
// Their keys can't collide with an email hash, which is 64 hex characters.

const counterKey = (name) => ({ emailHash: { S: `usage#${name}` } });
const usageKey = (now) => counterKey(now().toISOString().slice(0, 10));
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
  // Counts the amount only if the total stays within the limit. One conditional update, so requests
  // running at the same time cannot pass the limit together.
  const reserve = async (name, amount, limit, expiresAt) => {
    if (amount > limit) return false;
    try {
      await client.send(
        new commands.UpdateItemCommand({
          TableName: tableName,
          Key: counterKey(name),
          UpdateExpression: 'ADD rowCount :amount SET expiresAt = :expiresAt',
          ConditionExpression: 'attribute_not_exists(rowCount) OR rowCount <= :room',
          ExpressionAttributeValues: {
            ':amount': { N: String(amount) },
            ':room': { N: String(limit - amount) },
            ':expiresAt': { N: String(expiresAt) },
          },
        }),
      );
      return true;
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  };
  // Gives back an amount that was reserved but not used.
  const release = async (name, amount) => {
    await client.send(
      new commands.UpdateItemCommand({
        TableName: tableName,
        Key: counterKey(name),
        UpdateExpression: 'ADD rowCount :amount',
        ExpressionAttributeValues: { ':amount': { N: String(-amount) } },
      }),
    );
  };
  return Object.freeze({ add, today, reserve, release });
}
