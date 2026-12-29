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

variable "require_origin_secret" {
  description = "If true, every request must carry the x-proxy-origin-secret header that your front door (such as Cloudflare) adds. Store the value yourself, see README."
  type        = bool
  default     = false
}

variable "verify_webhook_secret" {
  description = "If true, /webhook refuses requests without the Plotline webhook secret. Store the value yourself, see README."
  type        = bool
  default     = false
}

variable "max_export_hours" {
  description = "Longest time range one export request can cover, in hours. 0 = no limit. Plotline's regular sync asks for up to 6."
  type        = number
  default     = 0
  validation {
    condition     = var.max_export_hours >= 0 && floor(var.max_export_hours) == var.max_export_hours
    error_message = "max_export_hours must be a whole number, 0 or more."
  }
}

variable "max_rows_per_request" {
  description = "Most rows one export or list request can return. 0 = no limit."
  type        = number
  default     = 0
  validation {
    condition     = var.max_rows_per_request >= 0 && floor(var.max_rows_per_request) == var.max_rows_per_request
    error_message = "max_rows_per_request must be a whole number, 0 or more."
  }
}

variable "max_rows_per_day" {
  description = "Most export and list rows returned per UTC day, over all requests. 0 = no limit."
  type        = number
  default     = 0
  validation {
    condition     = var.max_rows_per_day >= 0 && floor(var.max_rows_per_day) == var.max_rows_per_day
    error_message = "max_rows_per_day must be a whole number, 0 or more."
  }
}

variable "allowed_send_campaigns" {
  description = "If non-empty, only these Iterable campaign IDs can be sent. Empty = any campaign."
  type        = list(number)
  default     = []
  validation {
    condition     = alltrue([for id in var.allowed_send_campaigns : id > 0 && id <= 9007199254740991 && floor(id) == id])
    error_message = "allowed_send_campaigns must hold Iterable campaign IDs, which are whole numbers."
  }
}

variable "allowed_write_fields" {
  description = "If non-empty, only these user profile fields can be written. Empty = any field."
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for name in var.allowed_write_fields : trimspace(name) != ""])
    error_message = "allowed_write_fields must not hold an empty name."
  }
}

variable "max_sends_per_minute" {
  description = "Most messages per clock minute, over email, SMS and push together. 0 = no limit."
  type        = number
  default     = 0
  validation {
    condition     = var.max_sends_per_minute >= 0 && var.max_sends_per_minute <= 9007199254740991 && floor(var.max_sends_per_minute) == var.max_sends_per_minute
    error_message = "max_sends_per_minute must be a whole number, 0 or more."
  }
}

variable "max_sends_per_day" {
  description = "Most messages per UTC day, over email, SMS and push together. 0 = no limit."
  type        = number
  default     = 0
  validation {
    condition     = var.max_sends_per_day >= 0 && var.max_sends_per_day <= 9007199254740991 && floor(var.max_sends_per_day) == var.max_sends_per_day
    error_message = "max_sends_per_day must be a whole number, 0 or more."
  }
}

variable "max_profile_writes_per_minute" {
  description = "Most user profiles written per clock minute. 0 = no limit. Plotline writes up to 1000 users per request."
  type        = number
  default     = 0
  validation {
    condition     = var.max_profile_writes_per_minute >= 0 && var.max_profile_writes_per_minute <= 9007199254740991 && floor(var.max_profile_writes_per_minute) == var.max_profile_writes_per_minute
    error_message = "max_profile_writes_per_minute must be a whole number, 0 or more."
  }
}

variable "max_profile_writes_per_day" {
  description = "Most user profiles written per UTC day. 0 = no limit."
  type        = number
  default     = 0
  validation {
    condition     = var.max_profile_writes_per_day >= 0 && var.max_profile_writes_per_day <= 9007199254740991 && floor(var.max_profile_writes_per_day) == var.max_profile_writes_per_day
    error_message = "max_profile_writes_per_day must be a whole number, 0 or more."
  }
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
