-- The app's push tokens (Expo). rox keeps browser subscriptions in browser_push_subscription;
-- an app token isn't one, so this service keeps its own table. Applied by `npm run db:migrate`.
CREATE TABLE IF NOT EXISTS api_push_device (
  id INT AUTO_INCREMENT NOT NULL,
  member_id INT NOT NULL,
  token VARCHAR(255) NOT NULL,
  platform VARCHAR(16) NOT NULL,
  created DATETIME NOT NULL,
  last_seen DATETIME DEFAULT NULL,
  last_error VARCHAR(255) DEFAULT NULL,
  UNIQUE INDEX uniq_api_push_device_token (token),
  INDEX idx_api_push_device_member (member_id),
  PRIMARY KEY (id),
  CONSTRAINT fk_api_push_device_member FOREIGN KEY (member_id) REFERENCES member (id) ON DELETE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;
