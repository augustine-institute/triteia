# Triteia

A data storage tool designed to assist with integrations and automation pipelines.

1. Provide an API abstraction layer to save or load cached data to/from the DB.
2. Allow save and load cached data via Restful and GraphQL APIs.
3. Publish subscribable events with data differentials when cached data is written
    * Events will only be published if the record content changed or the event was named.
    * Includes the saved result and changes from previous.
    * Differences are expressed using JSON Patch.


## Deployment Options

[Terraform module for K8s deployment](https://github.com/augustine-institute/triteia/tree/main/tf/k8s)


## REST Examples

```bash
# initialize a collection of users
curl localhost:3000/collections -H 'Content-type: application/json' -d '{"id":"users"}'

# list all collections and record counts for each system
curl localhost:3000/collections

# save a record (file should contain system, id, globalId, name, content)
curl localhost:3000/collections/users -H 'Content-type: application/json' -d @jsonFile

# save a record using just the id and content
curl localhost:3000/collections/users/somewhere/12345/content -H 'Content-type: application/json' -X PUT -d '{"prop":"test"}'

# load a record
curl localhost:3000/collections/users/somewhere/12345

# load a record's history of changes
curl localhost:3000/history/users/somewhere/12345

# search history of changes across records
curl "localhost:3000/history/users/somewhere?after=2024-01-01&before=2024-12-31"

# load records by global id and system name
curl localhost:3000/collections/users/somewhere?globalId=4ebc7386-f87b-4e9a-8592-f7b40977d119

# list record references in all systems with the same global id
curl localhost:3000/collections/users?globalId=4ebc7386-f87b-4e9a-8592-f7b40977d119

# list records by name prefix
curl localhost:3000/collections/users?namePrefix=John

# list records created within a date range
curl "localhost:3000/collections/users?createdAfter=2024-01-01&createdBefore=2024-12-31"
```

## Document Structure

*   **collection:** The real-world type that's represented in multiple systems. This is the table name in the database. (ex: users, products, orders)
*   **globalId:** Your org-wide id for the real-world thing, which connects records across systems (ex: email, sku, uuid)
*   **system:** One of the places records are stored (ex: Accounting, Online-Store, YourApp)
*   **id:** The system-specific id for the record (ex: 1234, Some-ID)
*   **name:** A human readable name
*   **date:** A date for the record, if any is relevant
*   **content:** The record data that's stored in that system (Generally, this is the reponse from that system's api when loading the record.)
*   **createdAt:** When the record was added to Triteia
*   **updatedAt:** When the record was last updated in Triteia
*   **deletedAt:** A soft-delete timestamp that causes records to be hidden, unless specifically requested

## API Endpoint Summary

| Method | Endpoint                                                  | Description                                     |
| ------ | --------------------------------------------------------- | ----------------------------------------------- |
| GET    | `/`                                                       | Root endpoint - API overview                    |
| GET    | `/health`                                                 | Health check                                    |
| GET    | `/graphql`                                                | GraphQL interface                               |
| POST   | `/collections`                                            | Initialize a new collection                     |
| POST   | `/collections/:collection[:]migrate`                      | Add missing indexes to a collection             |
| GET    | `/collections`                                            | List all collections and their systems          |
| POST   | `/collections/:collection`                                | Save a document                                 |
| GET    | `/collections/:collection/:system?`                       | List documents                                  |
| GET    | `/collections/:collection/:system/:id`                    | Load a specific document                        |
| DELETE | `/collections/:collection/:system/:id`                    | Delete a document                               |
| GET    | `/collections/:collection/:system/:id/content`            | Load content only                               |
| PUT    | `/collections/:collection/:system/:id/content`            | Save content only                               |
| GET    | `/collections/:collection/:system/:id/related/:reqSystem?`| List related documents                          |
| GET    | `/history/:collection/:system?`                           | Search event history                            |
| GET    | `/history/:collection/:system/:id`                        | Retrieve full event history                     |
| POST   | `/history/:collection/:system/:id[:]replay`               | Replay full event history                       |
| POST   | `/history/:collection/:system?[:]replay`                  | Replay searched event history                   |

Boolean query parameters (`asc`, `deleted`, `withContent`, `merge`, `latest`) must be `true` or `false` (or `1` or `0`); other values are rejected with a 400 error.

## Health Check Endpoint

**GET `/health`**

*   **Description:**  Performs a health check on the application and its dependencies.  This endpoint is intended for monitoring and automated health checks.
*   **Example Request:**
    ```bash
    curl http://localhost:3000/health
    ```
*   **Response:**  A `HealthCheckResult` object indicating the status of the application.
*   **Notes:**  Critical for automated deployment and monitoring.

## GraphQL Endpoint

**GET/POST `/graphql`**

*   **Description:**  This the GraphQL interface that mirrors the REST functionality.
*   **Types:**
    * [Collection](src/schema/collection.graphql)
    * [Document](src/schema/document.graphql)
    * [Event](src/schema/event.graphql)
*   **Operations:**
    * [Mutations](src/schema/mutations.graphql)
    * [Queries](src/schema/queries.graphql)

## Collection Endpoints (Data Management)

### Initialize Collection

**POST `/collections`**

*   **Description:** Initializes a new collection. Requires an ID.
*   **Body:**
    ```json
    { "id": "table_name" }
    ```
*   **Example Request:**
    ```bash
    curl -X POST -H "Content-Type: application/json" -d '{"id": "users"}' http://localhost:3000/collections
    ```
*   **Response:** A `Collection` object.
*   **Notes:**  Creates the collection's tables and indexes if they don't exist, so it is safe to call repeatedly. Existing tables are not changed; if they are missing indexes, a warning is logged suggesting [Migrate Collection](#migrate-collection).

### Migrate Collection

**POST `/collections/:collection[:]migrate`**

*   **Description:** Updates an existing collection for a newer version:
    *   Adds any missing indexes. Indexes which already exist under another name are reused.
    *   Moves each record's `updatedAt` forward to its last event or deletion, where older versions left it behind (named events saved without other changes in MariaDB, and deletes in Postgres). History searches and replays rely on `updatedAt` being the time of the record's last change.
*   **Example Request:**
    ```bash
    curl -X POST http://localhost:3000/collections/users:migrate
    ```
*   **Response:** The collection ID, each index with its status (`created`, or `exists` with the name of the existing index), and the number of records whose `updatedAt` was repaired.
    ```json
    { "id": "users", "indexes": [{ "table": "usersEvents", "name": "usersEvents_at_system_id_idx", "columns": ["at", "system", "id"], "status": "created" }], "repairedRecords": 0 }
    ```
*   **Notes:** Building an index on a large table can take minutes, and the request waits for it to finish. Writes are not blocked: Postgres builds indexes concurrently (except on partitioned tables), and MariaDB uses online DDL, which fails rather than locking the table if that isn't possible. If a Postgres build fails, it leaves an invalid index, which the next migration rebuilds. Responds with a 404 error if the collection doesn't exist.

### List Collections

**GET `/collections`**

*   **Description:** Lists all available collections and their associated systems.
*   **Example Request:**
    ```bash
    curl http://localhost:3000/collections
    ```
*   **Response:** A list of collections, each with its ID, systems, and a count of records per system.
*   **Notes:** Provides a high-level overview of the data stored in Triteia.

### Save Document

**POST `/collections/:collection`**

*   **Description:** Saves a document to a specific collection.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
*   **Body:**
    ```json
    {
      "system": "system-name",
      "id": "document-id",
      "globalId": "global-id-value",
      "name": "Document Name",
      "date": "2024-10-27T10:00:00.000Z",
      "content": { "key": "value" },
      "event": { "name": "custom-event" }
    }
    ```
*   **Example Request:**
    ```bash
    curl -X POST -H "Content-Type: application/json" -d '{"system": "inventory", "id": "123", "globalId": "sku-123"}' http://localhost:3000/collections/products
    ```
*   **Response:** A `Document` object.
*   **Notes:**  `merge` option can be used (boolean).

### List Documents

**GET `/collections/:collection/:system?`**

*   **Description:** Lists records within a specific collection. Supports filtering by various fields, prefix matching, and date ranges.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (optional): A system to filter by.
*   **Query Parameters (Filtering):**
    *   `globalId`: Exact match for global ID.
    *   `globalIdPrefix`: Search for global IDs starting with this value.
    *   `name`: Exact match for name.
    *   `namePrefix`: Search for names starting with this value.
    *   `date`: Exact match for the record date.
    *   `dateAfter` / `dateBefore`: Filter by record date range.
    *   `createdAfter` / `createdBefore`: Filter by creation timestamp range.
    *   `updatedAfter` / `updatedBefore`: Filter by update timestamp range.
    *   `deleted`: Include deleted documents (boolean).
*   **Query Parameters (Pagination):**
    *   `pageSize`: Number of records to return (default 100).
    *   `pageToken`: Offset for the next page.
*   **Example Requests:**
    ```bash
    # Exact match
    curl "http://localhost:3000/collections/products?globalId=sku-123"
    # Prefix match
    curl "http://localhost:3000/collections/users?namePrefix=John"
    # Date range
    curl "http://localhost:3000/collections/orders?createdAfter=2024-01-01"
    ```
*   **Response:** A `ListResponse` containing an array of `Document` objects and a `nextPageToken`.
*   **Notes:** All filter parameters are optimized to use database indexes. Exact matches take precedence over prefix/range filters for the same field.

### Load Document

**GET `/collections/:collection/:system/:id`**

*   **Description:**  Loads a specific document by its URI.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (required): The system the document belongs to.
    *   `id` (required): The ID of the document.
    *   `deleted` (optional, query parameter):  Whether to include deleted documents (boolean).
    *   `at` (optional, query parameter): Load document at a specific timestamp.
*   **Example Request:**
    ```bash
    curl "http://localhost:3000/collections/products/inventory/123"
    ```
*   **Response:** A `Document` object.
*   **Notes:** Essential for retrieving individual records.

### Delete Document

**DELETE `/collections/:collection/:system/:id`**

*   **Description:** Deletes a document, marking it as deleted.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (required): The system of the document.
    *   `id` (required): The ID of the document.
    *   `deletedAt` (optional, query parameter):  The timestamp indicating when the document was deleted.
*   **Example Request:**
    ```bash
    curl -X DELETE http://localhost:3000/collections/products/inventory/sku-123
    ```
*   **Response:** A `Document` object.

### Save Content

**PUT `/collections/:collection/:system/:id/content`**

*   **Description:**  Saves just the content of a record.
*   **Parameters:**  Same as `Load Collection` endpoint.
*   **Body:** A `Record<string, unknown>` object containing the content to save.
*   **Example Request:**
    ```bash
    curl -X PUT -H "Content-Type: application/json" -d '{"new_key": "new_value"}' http://localhost:3000/collections/products/inventory/sku-123/content
    ```
*   **Response:**  A `JsonPatch` array representing the changes made.

### Load Content

**GET `/collections/:collection/:system/:id/content`**

*   **Description:**  Loads just the content of the record, skipping cache metadata.
*   **Parameters:**  Same as `Load Collection` endpoint.
*   **Response:** A `Record<string, unknown>` object representing the content.

### List Related Documents

**GET `/collections/:collection/:system/:id/related/:reqSystem?`**

*   **Description:** Lists records that share the same global ID as another document.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (required): The system of the document.
    *   `id` (required): The ID of the document.
    *   `reqSystem` (optional, in URL): The system to search related documents in.
    *   `withContent` (optional, query parameter):  Whether to include content (boolean).
    *   `deleted` (optional, query parameter): Whether to include deleted documents (boolean).
*   **Response:** An array of `Document` objects.

### Search History

**GET `/history/:collection/:system?`**

*   **Description:** Searches the event history across multiple documents within a collection. Supports filtering by various attributes and date ranges.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (optional): A system to filter by.
*   **Query Parameters (Filtering):**
    *   `globalId`: Exact match for global ID.
    *   `globalIdPrefix`: Search for global IDs starting with this value.
    *   `name`: Exact match for name.
    *   `namePrefix`: Search for names starting with this value.
    *   `before`: Upper bound for the event timestamp.
    *   `after`: Lower bound for the event timestamp.
*   **Query Parameters (Pagination):**
    *   `pageSize`: Number of events to return (default 100).
    *   `pageToken`: The `nextPageToken` from the previous response (opaque).
    *   `asc`: Sort events in ascending order (boolean).
*   **Example Request:**
    ```bash
    curl "http://localhost:3000/history/products?after=2024-01-01&globalIdPrefix=sku-"
    ```
*   **Response:** A `HistoryResponse` object.

### Load History

**GET `/history/:collection/:system/:id`**

*   **Description:** Retrieves the full history of changes for a specific document.
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (required): The system of the document.
    *   `id` (required): The ID of the document.
    *   `page` (optional, query parameter):  Page number for pagination.
    *   `pageSize` (optional, query parameter): Number of events per page.
    *   `asc` (optional, query parameter): Sort events in ascending order (boolean).
    *   `before` (optional, query parameter): Upper bound for the event timestamp.
    *   `after` (optional, query parameter): Lower bound for the event timestamp.
*   **Response:** A `HistoryResponse` object.

### Replay History

**POST `/history/:collection/:system/:id[:]replay`**

*   **Description:** Emits past events for a specific document. **Warning: This endpoint can cause significant performance issues and resource exhaustion if a large volume of historical events are replayed at once.**
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (required): The system of the document.
    *   `id` (required): The ID of the document.
*   **Query Parameters:**
    *   `delay` (optional): Delay between replayed events in milliseconds.
    *   `before` (optional): Upper bound for the event timestamp. Defaults to when the replay starts, so changes made during the replay are not sent twice.
    *   `after` (optional): Lower bound for the event timestamp. Earlier events are still loaded to rebuild the content, but are not emitted.
    *   `latest` (optional): `true` to emit only the record's current state (see [Latest State Replays](#latest-state-replays)).
*   **Notes:** Events are emitted in chronological order, and the request waits for each one to be published. A deletion is emitted after the record's last event. See [Replayed Events](#replayed-events).
*   **Example Request:**
    ```bash
    curl -X POST "http://localhost:3000/history/products/inventory/123:replay?after=2026-01-01&delay=100"
    ```
*   **Response:** Specifies the number of events replayed (`{ replayed: number }`).

### Replay Search History

**POST `/history/:collection/:system?[:]replay`**

*   **Description:** Emits past events across multiple documents within a collection based on search criteria. **Warning: This endpoint can cause significant performance issues and resource exhaustion if a large volume of historical events are replayed at once.**
*   **Parameters:**
    *   `collection` (required): The name of the collection.
    *   `system` (optional): A system to filter by.
*   **Query Parameters:**
    *   `delay` (optional): Delay between replayed events in milliseconds.
    *   `globalId` (optional): Exact match for global ID.
    *   `globalIdPrefix` (optional): Search for global IDs starting with this value.
    *   `name` (optional): Exact match for name.
    *   `namePrefix` (optional): Search for names starting with this value.
    *   `before` (optional): Upper bound for the event timestamp. Defaults to when the replay starts.
    *   `after` (optional): Lower bound for the event timestamp. The full history of each record changed since then is loaded to rebuild its content, but only later events are emitted.
    *   `latest` (optional): `true` to emit only each record's current state (see [Latest State Replays](#latest-state-replays)).
*   **Notes:** Events across all matching records are emitted in chronological order, interleaved with their deletions. The content of every record that is still being replayed is held in memory, so prefer narrow filters (`system`, `globalIdPrefix`, `after`) or `latest=true` for large collections. Collections created before this endpoint existed need the indexes it relies on; add them with [Migrate Collection](#migrate-collection). See [Replayed Events](#replayed-events).
*   **Example Request:**
    ```bash
    curl -X POST "http://localhost:3000/history/products:replay?after=2026-01-01&delay=100"

    # only the current state of each inventory record changed this year
    curl -X POST "http://localhost:3000/history/products/inventory:replay?after=2026-01-01&latest=true"
    ```
*   **Response:** Specifies the number of events replayed (`{ replayed: number }`).

### Latest State Replays

With `latest=true`, a replay emits one event per record instead of every change, for integrations which only need each record's current state. It is much lighter on the database, since the content is read as stored instead of rebuilt from each change.

*   A deleted record is emitted as `deleted`. Any other record is emitted as `updated`, with its last change as the `event`, or as `created` if it has only ever had one change.
*   Records are emitted in order of their last update. With `after`, only records updated or deleted since then are included.
*   `before` is not supported, because the state is as of the start of the replay. Records changed during the replay are skipped, since those changes are already emitted as they happen.

### Replayed Events

Replayed events are published to the same addresses as new changes, so existing consumers receive them. AMQP messages have a `replay` application property (a header in AMQP 0-9-1, e.g. RabbitMQ), which is `true` for replayed events and `false` for new changes. With `LOG_EVENTS`, replayed events are logged with `"replay":true`.

## Development

```bash
cp .env.default .env
docker-compose up
```

### Tests

```bash
# unit tests
docker-compose run --rm --no-deps api npm run test

# e2e tests
docker-compose run --rm api npm run test:e2e

# test coverage
docker-compose run --rm api npm run test:cov
```
