-- Nearby people and chat rooms (src/nearby/). Applied by `npm run db:migrate`.
-- Coordinates are rounded to 3 decimals (~100 m) before they are stored and never leave the server.

-- Where a member is, while the app's Nearby screen is open (a heartbeat every minute).
-- visible: listed under "People nearby"; any fresh row (updated within 15 minutes) may create or join rooms.
CREATE TABLE IF NOT EXISTS api_nearby_presence (
  member_id INT NOT NULL,
  lat DECIMAL(8,5) NOT NULL,
  lng DECIMAL(8,5) NOT NULL,
  visible TINYINT(1) NOT NULL DEFAULT 0,
  updated DATETIME NOT NULL,
  INDEX idx_api_nearby_presence_lat_lng (lat, lng),
  INDEX idx_api_nearby_presence_updated (updated),
  PRIMARY KEY (member_id),
  CONSTRAINT fk_api_nearby_presence_member FOREIGN KEY (member_id) REFERENCES member (id) ON DELETE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;

-- A room sits where its creator was when they opened it; closed once its last member leaves.
CREATE TABLE IF NOT EXISTS api_room (
  id INT AUTO_INCREMENT NOT NULL,
  creator_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  lat DECIMAL(8,5) NOT NULL,
  lng DECIMAL(8,5) NOT NULL,
  created DATETIME NOT NULL,
  closed DATETIME DEFAULT NULL,
  INDEX idx_api_room_closed_lat_lng (closed, lat, lng),
  INDEX idx_api_room_creator (creator_id),
  PRIMARY KEY (id),
  CONSTRAINT fk_api_room_creator FOREIGN KEY (creator_id) REFERENCES member (id) ON DELETE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;

-- Who is in which room. UNIQUE(member_id): a member is in one room at a time.
CREATE TABLE IF NOT EXISTS api_room_member (
  room_id INT NOT NULL,
  member_id INT NOT NULL,
  joined DATETIME NOT NULL,
  UNIQUE INDEX uniq_api_room_member_member (member_id),
  INDEX idx_api_room_member_room (room_id),
  PRIMARY KEY (room_id, member_id),
  CONSTRAINT fk_api_room_member_room FOREIGN KEY (room_id) REFERENCES api_room (id) ON DELETE CASCADE,
  CONSTRAINT fk_api_room_member_member FOREIGN KEY (member_id) REFERENCES member (id) ON DELETE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;

-- Requests to join. A declined request stays (DECLINED) while the room is open, so the member
-- can't ask the same room again; an accepted or cancelled one is deleted.
CREATE TABLE IF NOT EXISTS api_room_request (
  id INT AUTO_INCREMENT NOT NULL,
  room_id INT NOT NULL,
  member_id INT NOT NULL,
  status ENUM('PENDING', 'DECLINED') NOT NULL DEFAULT 'PENDING',
  created DATETIME NOT NULL,
  decided_by_id INT DEFAULT NULL,
  decided DATETIME DEFAULT NULL,
  UNIQUE INDEX uniq_api_room_request_room_member (room_id, member_id),
  INDEX idx_api_room_request_member_status (member_id, status),
  PRIMARY KEY (id),
  CONSTRAINT fk_api_room_request_room FOREIGN KEY (room_id) REFERENCES api_room (id) ON DELETE CASCADE,
  CONSTRAINT fk_api_room_request_member FOREIGN KEY (member_id) REFERENCES member (id) ON DELETE CASCADE,
  CONSTRAINT fk_api_room_request_decided_by FOREIGN KEY (decided_by_id) REFERENCES member (id) ON DELETE SET NULL
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;

-- The room's group chat.
CREATE TABLE IF NOT EXISTS api_room_message (
  id INT AUTO_INCREMENT NOT NULL,
  room_id INT NOT NULL,
  author_id INT NOT NULL,
  body TEXT NOT NULL,
  created DATETIME NOT NULL,
  INDEX idx_api_room_message_room_id (room_id, id),
  INDEX idx_api_room_message_author (author_id),
  PRIMARY KEY (id),
  CONSTRAINT fk_api_room_message_room FOREIGN KEY (room_id) REFERENCES api_room (id) ON DELETE CASCADE,
  CONSTRAINT fk_api_room_message_author FOREIGN KEY (author_id) REFERENCES member (id) ON DELETE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE `utf8mb4_unicode_ci` ENGINE = InnoDB;
