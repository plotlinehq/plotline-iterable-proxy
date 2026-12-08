output "proxy_url" {
  description = "Give this URL to Plotline as the Iterable base URL."
  value       = trimsuffix(aws_lambda_function_url.proxy.function_url, "/")
}

output "webhook_url" {
  description = "Set this as the webhook endpoint in Iterable (instead of the Plotline URL)."
  value       = "${trimsuffix(aws_lambda_function_url.proxy.function_url, "/")}/webhook"
}

output "iterable_key_secret_name" {
  description = "Put your Iterable API key in this secret (see README)."
  value       = aws_secretsmanager_secret.iterable_key.name
}

output "proxy_key_secret_name" {
  description = "Read the proxy key from this secret and give it to Plotline."
  value       = aws_secretsmanager_secret.proxy_key.name
}

output "function_name" {
  description = "Name of the proxy Lambda function."
  value       = aws_lambda_function.proxy.function_name
}

output "aws_region" {
  description = "Region the proxy is deployed in."
  value       = data.aws_region.current.region
}
