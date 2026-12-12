workspace "Parity" "One architecture, loaded from DSL and from its structurizr-cli export" {
  !identifiers flat
  model {
    properties {
      "structurizr.groupSeparator" "/"
    }
    customer = person "Customer" "A shopper" "vip"
    partner = person "Partner" "External partner" "External"
    payment = softwareSystem "Payment Provider" "Stripe" "psp,External"
    crm = softwareSystem "CRM" "Vendor CRM" {
      tags "External"
      crmApi = container "CRM API" "Vendor API" "REST"
    }
    sensor = element "Sensor" "IoT" "Temperature sensor" "hardware"
    group "Acme" {
      shop = softwareSystem "Shop" "Online shop" {
        group "Front" {
          group "Inner" {
            web = container "Web App" "SPA" "React" "frontend"
          }
        }
        ordersApi = container "Orders API" "Handles orders" "Go" {
          perspectives {
            "Security" "OAuth2" "high"
            "Ops" "Runbook"
          }
        }
        ordersDb = container "Orders DB" "Orders data" "PostgreSQL" "Database"
        events = container "Events" "Domain events" "Kafka" "Queue"
        legacy = container "Legacy Feed" "Old feed" "SOAP" "External"
        billing = container "Billing Service" {
          invoiceCtrl = component "Invoice Controller" "REST" "Spring MVC"
          invoiceStore = component "Invoice Store" "Invoices" "MySQL" "Database"
          invoiceQueue = component "Invoice Queue" "Outbox" "RabbitMQ"
        }
      }
    }
    customer -> web "Uses" "HTTPS"
    partner -> ordersApi "Calls" "REST"
    web -> ordersApi "Calls" "JSON/HTTPS"
    ordersApi -> ordersDb "Reads/Writes" "SQL"
    ordersApi -> events "Publishes" "Kafka" {
      tags "async"
    }
    ordersApi -> payment "Charges" "HTTPS"
    ordersApi -> crmApi "Syncs" "REST"
    invoiceCtrl -> invoiceStore "Stores" "JDBC"
    invoiceCtrl -> invoiceQueue "Enqueues"
    legacy -> ordersApi "Pushes"
    sensor -> ordersApi "Reports"
    customer -> shop "Buys from"
    shop -> payment "Pays via"
  }
  views {
  }
}
