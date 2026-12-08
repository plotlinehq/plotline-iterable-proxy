variable "name" {
  description = "Name prefix for every resource this module creates."
  type        = string
  default     = "plotline-iterable-proxy"
}

variable "aws_region" {
  description = "AWS region to deploy in. Leave unset to use the region of your AWS environment (AWS_REGION or your profile)."
  type        = string
  default     = null
}

variable "iterable_region" {
  description = "Iterable data center of your project: US or EU."
  type        = string
  default     = "US"
  validation {
    condition     = contains(["US", "EU"], var.iterable_region)
    error_message = "iterable_region must be US or EU."
  }
}

variable "plotline_webhook_url" {
  description = "Plotline callback URL that sanitized Iterable webhooks are forwarded to. Empty disables forwarding."
  type        = string
  default     = ""
}

variable "read_only" {
  description = "If true, sends and user profile writes are refused. Plotline can only read."
  type        = bool
  default     = false
}

variable "allowed_user_fields" {
  description = "If non-empty, ONLY these user profile fields are returned to Plotline (PII fields stay blocked even if listed)."
  type        = list(string)
  default     = []
}

variable "allowed_events" {
  description = "If non-empty, ONLY these custom event names are returned to Plotline."
  type        = list(string)
  default     = []
}

variable "allowed_event_properties" {
  description = "If non-empty, ONLY these event property names are returned to Plotline."
  type        = list(string)
  default     = []
}

variable "blocked_fields" {
  description = "Extra field names to remove everywhere, on top of the built-in PII list."
  type        = list(string)
  default     = []
}

variable "memory_mb" {
  description = "Lambda memory in MB."
  type        = number
  default     = 512
}

variable "log_retention_days" {
  description = "CloudWatch log retention. Logs hold row counts only, never row contents."
  type        = number
  default     = 14
}

variable "secret_recovery_window_days" {
  description = "Days Secrets Manager keeps a deleted secret recoverable (0 deletes immediately, so a redeploy can reuse the names)."
  type        = number
  default     = 0
}

variable "tags" {
  description = "Extra tags for every resource."
  type        = map(string)
  default     = {}
}
