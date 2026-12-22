export const sourceFixtures = [
  { framework: 'Laravel', manifest: ['composer.json', '{"require":{"laravel/framework":"12.0.0"}}'], files: {
    'routes/api.php': `<?php use App\\Http\\Controllers\\OrderController; Route::get('/orders', [OrderController::class, 'index']);`,
    'app/Http/Controllers/OrderController.php': `<?php namespace App\\Http\\Controllers; use App\\Services\\OrderService; class OrderController extends Controller { public function index(OrderService $service) { return $service->list(); } }`,
    'app/Services/OrderService.php': `<?php namespace App\\Services; use App\\Repositories\\OrderRepository; class OrderService { public function __construct(private OrderRepository $repo) {} }`,
    'app/Repositories/OrderRepository.php': `<?php namespace App\\Repositories; use App\\Models\\Order; class OrderRepository { public function list() { return Order::all(); } }`,
    'app/Models/Order.php': `<?php namespace App\\Models; use Illuminate\\Database\\Eloquent\\Model; class Order extends Model {}`,
  } },
  ...['Express', 'Hono'].map(framework => ({ framework, manifest: ['package.json', JSON.stringify({ dependencies: { [framework.toLowerCase()]: '4.0.0' } })], files: {
    'src/routes.ts': `import ${framework === 'Hono' ? '{ Hono }' : 'express'} from '${framework.toLowerCase()}'; import { OrderController } from './OrderController'; const app = ${framework === 'Hono' ? 'new Hono()' : 'express()'}; app.get('/orders', OrderController.list);`,
    'src/OrderController.ts': `import { OrderService } from './OrderService'; export class OrderController { static list() { return OrderService.list(); } }`,
    'src/OrderService.ts': `import { OrderRepository } from './OrderRepository'; export class OrderService { static list() { return OrderRepository.list(); } }`,
    'src/OrderRepository.ts': `import { Order } from './Order'; export class OrderRepository { static list() { return Order.findAll(); } }`,
    'src/Order.ts': `import { Model } from 'sequelize'; export class Order extends Model {}`,
  } })),
  { framework: 'NestJS', manifest: ['package.json', '{"dependencies":{"@nestjs/core":"11.0.0"}}'], files: {
    'src/OrderController.ts': `import { Controller, Get } from '@nestjs/common'; import { OrderService } from './OrderService'; @Controller('orders') export class OrderController { constructor(private service: OrderService) {} @Get() list() { return this.service.list(); } }`,
    'src/OrderService.ts': `import { Injectable } from '@nestjs/common'; import { OrderRepository } from './OrderRepository'; @Injectable() export class OrderService { constructor(private repo: OrderRepository) {} }`,
    'src/OrderRepository.ts': `import { Injectable } from '@nestjs/common'; import { Order } from './Order'; @Injectable() export class OrderRepository { list() { return Order.find(); } }`,
    'src/Order.ts': `import { Entity } from 'typeorm'; @Entity() export class Order {}`,
  } },
  { framework: 'Django', manifest: ['requirements.txt', 'Django==5.2.0'], files: {
    'shop/urls.py': `from django.urls import path\nfrom .views import orders\nurlpatterns = [path('orders/', orders)]`,
    'shop/views.py': `from .services import list_orders\ndef orders(request):\n    return list_orders()`,
    'shop/services.py': `from .repositories import load_orders\ndef list_orders():\n    return load_orders()`,
    'shop/repositories.py': `from .models import Order\ndef load_orders():\n    return Order.objects.all()`,
    'shop/models.py': `from django.db import models\nclass Order(models.Model):\n    pass`,
  } },
  { framework: 'FastAPI', manifest: ['requirements.txt', 'fastapi==0.115.0'], files: {
    'app/routes.py': `from fastapi import FastAPI\nfrom .services import list_orders\napp = FastAPI()\n@app.get('/orders')\ndef orders():\n    return list_orders()`,
    'app/services.py': `from .repositories import load_orders\ndef list_orders():\n    return load_orders()`,
    'app/repositories.py': `from .models import Order\ndef load_orders():\n    return session.query(Order).all()`,
    'app/models.py': `from sqlmodel import SQLModel\nclass Order(SQLModel, table=True):\n    pass`,
  } },
  { framework: 'Spring', manifest: ['pom.xml', '<project><groupId>org.springframework.boot</groupId></project>'], files: {
    'src/main/java/shop/OrderController.java': `package shop; import org.springframework.web.bind.annotation.*; @RestController public class OrderController { private OrderService service; @GetMapping("/orders") public Object list() { return service.list(); } }`,
    'src/main/java/shop/OrderService.java': `package shop; import org.springframework.stereotype.Service; @Service public class OrderService { private OrderRepository repo; }`,
    'src/main/java/shop/OrderRepository.java': `package shop; import org.springframework.data.jpa.repository.JpaRepository; public interface OrderRepository extends JpaRepository<Order, Long> {}`,
    'src/main/java/shop/Order.java': `package shop; import jakarta.persistence.Entity; @Entity public class Order {}`,
  } },
  { framework: '.NET', manifest: ['Shop.csproj', '<Project Sdk="Microsoft.NET.Sdk.Web" />'], files: {
    'Controllers/OrderController.cs': `using Microsoft.AspNetCore.Mvc; namespace Shop; [ApiController] public class OrderController : ControllerBase { private OrderService service; [HttpGet("orders")] public object List() => service.List(); }`,
    'Services/OrderService.cs': `namespace Shop; public class OrderService { private OrderRepository repo; }`,
    'Repositories/OrderRepository.cs': `namespace Shop; public class OrderRepository { public Order Find() => new Order(); }`,
    'Models/Order.cs': `using System.ComponentModel.DataAnnotations.Schema; namespace Shop; [Table("orders")] public class Order {}`,
  } },
];
