CREATE TABLE `product_search_terms` (
	`product_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`kind` varchar(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`value` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	CONSTRAINT `pk_product_search_terms` PRIMARY KEY(`product_id`,`kind`,`value`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `products` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`name` varchar(200) NOT NULL,
	`description` text NOT NULL,
	`price` double NOT NULL,
	`image` json NOT NULL,
	`category` varchar(200) NOT NULL,
	`sub_category` varchar(100) NOT NULL DEFAULT '',
	`attributes` json NOT NULL,
	`variant_images` json NOT NULL,
	`variant_prices` json NOT NULL,
	`variants` json NOT NULL,
	`specifications` json NOT NULL,
	`sizes` json NOT NULL,
	`stock` int NOT NULL DEFAULT 50,
	`size_stock` json NOT NULL,
	`bestseller` boolean NOT NULL DEFAULT false,
	`date` bigint NOT NULL,
	`discount` double NOT NULL DEFAULT 0,
	`rating_average` double NOT NULL DEFAULT 0,
	`rating_count` int NOT NULL DEFAULT 0,
	`search_version` int NOT NULL DEFAULT 0,
	`search_name` varchar(400) NOT NULL DEFAULT '',
	`search_sku_text` text NOT NULL,
	`max_active_variant_discount` double NOT NULL DEFAULT 0,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `products_id` PRIMARY KEY(`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `categories` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`name` varchar(100) NOT NULL,
	`slug` varchar(150) NOT NULL,
	`description` varchar(500) NOT NULL DEFAULT '',
	`image` varchar(1024) NOT NULL DEFAULT '',
	`emoji` varchar(32) NOT NULL DEFAULT '',
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `categories_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_categories_slug` UNIQUE(`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `newsletter_subscribers` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`email` varchar(254) NOT NULL,
	`source` varchar(50) NOT NULL DEFAULT 'storefront',
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `newsletter_subscribers_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_newsletter_subscribers_email` UNIQUE(`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`product_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_name` varchar(100) NOT NULL,
	`rating` double NOT NULL,
	`title` varchar(120) NOT NULL DEFAULT '',
	`comment` text NOT NULL,
	`verified_purchase` boolean NOT NULL DEFAULT false,
	`status` varchar(10) NOT NULL DEFAULT 'pending',
	`is_approved` boolean NOT NULL DEFAULT false,
	`approval_token` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`approval_token_expires_at` datetime(3),
	`approved_by` char(24) CHARACTER SET ascii COLLATE ascii_bin,
	`approved_by_email` varchar(254) NOT NULL DEFAULT '',
	`approved_at` datetime(3),
	`rejection_reason` varchar(500) NOT NULL DEFAULT '',
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `reviews_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_reviews_product_user` UNIQUE(`product_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `site_content` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`content_key` varchar(100) NOT NULL,
	`data` json NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `site_content_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_site_content_key` UNIQUE(`content_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `sub_categories` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`category_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`position` int NOT NULL,
	`name` varchar(100) NOT NULL,
	`slug` varchar(150) NOT NULL,
	`description` varchar(500) NOT NULL DEFAULT '',
	`image` varchar(1024) NOT NULL DEFAULT '',
	`emoji` varchar(32) NOT NULL DEFAULT '',
	`created_at` datetime(3),
	`updated_at` datetime(3),
	CONSTRAINT `sub_categories_id` PRIMARY KEY(`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `cart_items` (
	`seq` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`product_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`label` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`quantity` int NOT NULL,
	CONSTRAINT `cart_items_seq` PRIMARY KEY(`seq`),
	CONSTRAINT `uniq_cart_items_line` UNIQUE(`user_id`,`product_id`,`label`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `order_items` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`order_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`position` int NOT NULL,
	`product_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`variant_id` varchar(255),
	`quantity` int NOT NULL,
	`price_at_time_of_purchase` double NOT NULL,
	`name` varchar(255),
	`category` varchar(200) NOT NULL DEFAULT 'General',
	`size` varchar(255),
	`image` json NOT NULL,
	CONSTRAINT `order_items_id` PRIMARY KEY(`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `orders` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`razorpay_order_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`order_number` varchar(64),
	`sub_total` double NOT NULL,
	`tax_amount` double NOT NULL DEFAULT 0,
	`shipping_cost` double NOT NULL DEFAULT 0,
	`discount_amount` double NOT NULL DEFAULT 0,
	`grand_total` double NOT NULL,
	`ship_first_name` varchar(60) NOT NULL,
	`ship_last_name` varchar(60) NOT NULL DEFAULT '',
	`ship_email` varchar(254),
	`ship_phone` varchar(20) NOT NULL,
	`ship_street` varchar(200) NOT NULL,
	`ship_city` varchar(80) NOT NULL,
	`ship_state` varchar(80) NOT NULL,
	`ship_zipcode` varchar(12) NOT NULL,
	`ship_country` varchar(60) NOT NULL,
	`fulfillment_status` varchar(20) NOT NULL DEFAULT 'Pending',
	`payment_status` varchar(20) NOT NULL DEFAULT 'Unpaid',
	`coupon` varchar(100) NOT NULL DEFAULT '',
	`idempotency_key` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`notes` varchar(500) NOT NULL DEFAULT '',
	`keep_cart` boolean NOT NULL DEFAULT false,
	`stock_released` boolean NOT NULL DEFAULT false,
	`reservation_expires_at` datetime(3),
	`cancelled_by` varchar(10),
	`requires_refund` boolean NOT NULL DEFAULT false,
	`delivered_at` datetime(3),
	`cancelled_at` datetime(3),
	`cancellation_reason` text,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `orders_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_orders_razorpay_order_id` UNIQUE(`razorpay_order_id`),
	CONSTRAINT `uniq_orders_idempotency_key` UNIQUE(`idempotency_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `payment_attempts` (
	`payment_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`razorpay_payment_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`position` int NOT NULL,
	`attempt` int,
	`status` varchar(20) NOT NULL,
	`method` varchar(50),
	`amount_paise` bigint,
	`error_code` varchar(100),
	`error_description` text,
	`error_reason` varchar(255),
	`error_source` varchar(100),
	`error_step` varchar(100),
	`created_at` datetime(3),
	`recorded_at` datetime(3) NOT NULL,
	CONSTRAINT `pk_payment_attempts` PRIMARY KEY(`payment_id`,`razorpay_payment_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `payments` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`order_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`razorpay_order_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`razorpay_payment_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`payment_provider` varchar(20) NOT NULL DEFAULT 'Razorpay',
	`payment_method` varchar(50),
	`amount` double NOT NULL,
	`amount_paise` bigint,
	`currency` varchar(10) NOT NULL DEFAULT 'INR',
	`status` varchar(20) NOT NULL DEFAULT 'Initiated',
	`attempts_version` int NOT NULL DEFAULT 0,
	`failed_attempts` int NOT NULL DEFAULT 0,
	`succeeded_on_attempt` int,
	`refunded_paise` bigint,
	`amount_refunded` double,
	`last_refunded_at` datetime(3),
	`extra_payment_ids` json,
	`refunded_extra_payment_ids` json,
	`gateway_response` json,
	`error_message` text,
	`last_reconciled_at` datetime(3),
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `payments_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_payments_razorpay_order_id` UNIQUE(`razorpay_order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `webhook_events` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`provider` varchar(20) NOT NULL,
	`event_id` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`event_type` varchar(100) NOT NULL DEFAULT '',
	`status` varchar(20) NOT NULL DEFAULT 'processing',
	`outcome` varchar(100),
	`attempts` int NOT NULL DEFAULT 1,
	`last_error` text,
	`payload_hash` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`summary` json NOT NULL,
	`payment_record_id` char(24) CHARACTER SET ascii COLLATE ascii_bin,
	`order_id` char(24) CHARACTER SET ascii COLLATE ascii_bin,
	`received_at` datetime(3) NOT NULL,
	`claimed_at` datetime(3) NOT NULL,
	`processed_at` datetime(3),
	CONSTRAINT `webhook_events_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_webhook_events_provider_event` UNIQUE(`provider`,`event_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `otps` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`target` varchar(254) NOT NULL,
	`channel` varchar(10) NOT NULL,
	`purpose` varchar(10) NOT NULL,
	`code_hash` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`sent_at` datetime(3) NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	CONSTRAINT `otps_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_otps_target_purpose` UNIQUE(`target`,`purpose`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `password_resets` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`token_hash` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	CONSTRAINT `password_resets_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_password_resets_user` UNIQUE(`user_id`),
	CONSTRAINT `uniq_password_resets_token` UNIQUE(`token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `token_blacklist` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`token_hash` varchar(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `token_blacklist_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_token_blacklist_hash` UNIQUE(`token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `user_addresses` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`position` int NOT NULL,
	`label` varchar(10) NOT NULL DEFAULT 'Home',
	`first_name` varchar(60) NOT NULL,
	`last_name` varchar(60) NOT NULL DEFAULT '',
	`phone` varchar(20) NOT NULL,
	`street` varchar(200) NOT NULL,
	`city` varchar(80) NOT NULL,
	`state` varchar(80) NOT NULL,
	`zipcode` varchar(12) NOT NULL,
	`country` varchar(60) NOT NULL DEFAULT 'India',
	`is_default` boolean NOT NULL DEFAULT false,
	`created_at` datetime(3),
	`updated_at` datetime(3),
	CONSTRAINT `user_addresses_id` PRIMARY KEY(`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `user_backup_codes` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`position` int NOT NULL,
	`code` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`used` boolean NOT NULL DEFAULT false,
	CONSTRAINT `user_backup_codes_id` PRIMARY KEY(`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `user_wishlist` (
	`seq` bigint unsigned AUTO_INCREMENT NOT NULL,
	`user_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`product_id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	CONSTRAINT `user_wishlist_seq` PRIMARY KEY(`seq`),
	CONSTRAINT `uniq_user_wishlist_product` UNIQUE(`user_id`,`product_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `users` (
	`id` char(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	`name` varchar(100) NOT NULL,
	`email` varchar(254),
	`email_verified` boolean NOT NULL DEFAULT false,
	`password` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
	`role` varchar(20) NOT NULL DEFAULT 'user',
	`phone` varchar(20) NOT NULL DEFAULT '',
	`mobile` varchar(16),
	`pincode` varchar(6),
	`whatsapp_opt_in` boolean NOT NULL DEFAULT false,
	`token_version` int NOT NULL DEFAULT 0,
	`two_factor_enabled` boolean NOT NULL DEFAULT false,
	`two_factor_secret` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT '',
	`two_factor_temp_secret` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT '',
	`two_factor_last_step` bigint,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `uniq_users_email` UNIQUE(`email`),
	CONSTRAINT `uniq_users_mobile` UNIQUE(`mobile`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `job_locks` (
	`name` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`owner` varchar(100) NOT NULL,
	`locked_until` datetime(3) NOT NULL,
	`acquired_at` datetime(3) NOT NULL,
	CONSTRAINT `job_locks_name` PRIMARY KEY(`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
CREATE TABLE `rate_limits` (
	`limit_key` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
	`hits` int NOT NULL DEFAULT 0,
	`reset_time` datetime(3) NOT NULL,
	CONSTRAINT `rate_limits_limit_key` PRIMARY KEY(`limit_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;
--> statement-breakpoint
ALTER TABLE `product_search_terms` ADD CONSTRAINT `fk_product_search_terms_product` FOREIGN KEY (`product_id`) REFERENCES `products`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `sub_categories` ADD CONSTRAINT `fk_sub_categories_category` FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `cart_items` ADD CONSTRAINT `fk_cart_items_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_items` ADD CONSTRAINT `fk_order_items_order` FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `payment_attempts` ADD CONSTRAINT `fk_payment_attempts_payment` FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_addresses` ADD CONSTRAINT `fk_user_addresses_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_backup_codes` ADD CONSTRAINT `fk_user_backup_codes_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `user_wishlist` ADD CONSTRAINT `fk_user_wishlist_user` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `idx_product_search_terms_lookup` ON `product_search_terms` (`kind`,`value`);--> statement-breakpoint
CREATE INDEX `idx_products_name` ON `products` (`name`);--> statement-breakpoint
CREATE INDEX `idx_products_stock` ON `products` (`stock`);--> statement-breakpoint
CREATE INDEX `idx_products_date` ON `products` (`date`,`id`);--> statement-breakpoint
CREATE INDEX `idx_products_price` ON `products` (`price`,`id`);--> statement-breakpoint
CREATE INDEX `idx_products_category_date` ON `products` (`category`,`date`,`id`);--> statement-breakpoint
CREATE INDEX `idx_products_category_price` ON `products` (`category`,`price`,`id`);--> statement-breakpoint
CREATE INDEX `idx_products_bestseller_date` ON `products` (`bestseller`,`date`,`id`);--> statement-breakpoint
CREATE INDEX `idx_products_category_sub` ON `products` (`category`,`sub_category`);--> statement-breakpoint
CREATE INDEX `idx_categories_name` ON `categories` (`name`);--> statement-breakpoint
CREATE INDEX `idx_reviews_product_created` ON `reviews` (`product_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_reviews_product_status` ON `reviews` (`product_id`,`status`);--> statement-breakpoint
CREATE INDEX `idx_reviews_user` ON `reviews` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_reviews_status` ON `reviews` (`status`);--> statement-breakpoint
CREATE INDEX `idx_reviews_is_approved` ON `reviews` (`is_approved`);--> statement-breakpoint
CREATE INDEX `idx_reviews_approval_token` ON `reviews` (`approval_token`);--> statement-breakpoint
CREATE INDEX `idx_sub_categories_category` ON `sub_categories` (`category_id`,`position`);--> statement-breakpoint
CREATE INDEX `idx_cart_items_product` ON `cart_items` (`product_id`);--> statement-breakpoint
CREATE INDEX `idx_order_items_order` ON `order_items` (`order_id`,`position`);--> statement-breakpoint
CREATE INDEX `idx_order_items_product` ON `order_items` (`product_id`);--> statement-breakpoint
CREATE INDEX `idx_orders_order_number` ON `orders` (`order_number`);--> statement-breakpoint
CREATE INDEX `idx_orders_created` ON `orders` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_orders_user_created` ON `orders` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_orders_fulfillment_created` ON `orders` (`fulfillment_status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_orders_payment_created` ON `orders` (`payment_status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_orders_reservation` ON `orders` (`payment_status`,`fulfillment_status`,`reservation_expires_at`);--> statement-breakpoint
CREATE INDEX `idx_payment_attempts_payment` ON `payment_attempts` (`payment_id`,`position`);--> statement-breakpoint
CREATE INDEX `idx_payment_attempts_rzp_payment` ON `payment_attempts` (`razorpay_payment_id`);--> statement-breakpoint
CREATE INDEX `idx_payments_razorpay_payment_id` ON `payments` (`razorpay_payment_id`);--> statement-breakpoint
CREATE INDEX `idx_payments_created` ON `payments` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_payments_order_created` ON `payments` (`order_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_payments_user_created` ON `payments` (`user_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_payments_status_created` ON `payments` (`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_payments_provider_status` ON `payments` (`payment_provider`,`status`);--> statement-breakpoint
CREATE INDEX `idx_payments_status_reconciled` ON `payments` (`status`,`last_reconciled_at`);--> statement-breakpoint
CREATE INDEX `idx_webhook_events_received` ON `webhook_events` (`received_at`);--> statement-breakpoint
CREATE INDEX `idx_webhook_events_payment_received` ON `webhook_events` (`payment_record_id`,`received_at`);--> statement-breakpoint
CREATE INDEX `idx_webhook_events_status_received` ON `webhook_events` (`status`,`received_at`);--> statement-breakpoint
CREATE INDEX `idx_otps_expires` ON `otps` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_password_resets_expires` ON `password_resets` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_token_blacklist_expires` ON `token_blacklist` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_user_addresses_user` ON `user_addresses` (`user_id`,`position`);--> statement-breakpoint
CREATE INDEX `idx_user_backup_codes_user` ON `user_backup_codes` (`user_id`,`position`);--> statement-breakpoint
CREATE INDEX `idx_user_wishlist_product` ON `user_wishlist` (`product_id`);--> statement-breakpoint
CREATE INDEX `idx_users_created` ON `users` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `idx_rate_limits_reset` ON `rate_limits` (`reset_time`);
--> statement-breakpoint
ALTER TABLE `products` ADD FULLTEXT INDEX `ft_products_text` (`name`, `description`, `category`);
